import { deflateRawSync } from "node:zlib"
import { execFileSync } from "node:child_process"
import { visit } from "unist-util-visit"

/**
 * @typedef {object} PlantumlSvgOptions
 * @property {string} server PlantUML server base URL, no trailing slash
 * @property {string} format svg | png
 * @property {string} preamble lines prepended to every diagram
 * @property {number} timeoutMs per-request timeout in ms
 */

/** @type {PlantumlSvgOptions} */
const defaultOptions = {
  server: "http://127.0.0.1:8080",
  format: "svg",
  preamble: "",
  timeoutMs: 20000,
}

// PlantUML text encoding: raw deflate + PlantUML's 6-bit base64-like scheme.
// https://plantuml.com/text-encoding
function encode6bit(b) {
  if (b < 10) return String.fromCharCode(48 + b)
  b -= 10
  if (b < 26) return String.fromCharCode(65 + b)
  b -= 26
  if (b < 26) return String.fromCharCode(97 + b)
  b -= 26
  if (b === 0) return "-"
  if (b === 1) return "_"
  return "?"
}

function append3bytes(b1, b2, b3) {
  const c1 = b1 >> 2
  const c2 = ((b1 & 0x3) << 4) | (b2 >> 4)
  const c3 = ((b2 & 0xf) << 2) | (b3 >> 6)
  const c4 = b3 & 0x3f
  return encode6bit(c1 & 0x3f) + encode6bit(c2 & 0x3f) + encode6bit(c3 & 0x3f) + encode6bit(c4 & 0x3f)
}

function encode64(data) {
  let r = ""
  for (let i = 0; i < data.length; i += 3) {
    if (i + 2 >= data.length) break
    r += append3bytes(data[i], data[i + 1], data[i + 2])
  }
  const rem = data.length % 3
  if (rem === 1) r += append3bytes(data[data.length - 1], 0, 0)
  else if (rem === 2) r += append3bytes(data[data.length - 2], data[data.length - 1], 0)
  return r
}

const cache = new Map()

// PlantUML stamps width/height attrs + an inline pixel style on the <svg>,
// which overrides any stylesheet and makes scaling impossible. Keep the
// viewBox, drop the fixed sizing.
function normalizeSvg(svg) {
  return svg
    .replace(/(<svg[^>]*?)\s+width="[^"]*"/i, "$1")
    .replace(/(<svg[^>]*?)\s+height="[^"]*"/i, "$1")
    .replace(/(<svg[^>]*?)\s+style="[^"]*"/i, "$1")
}

function renderSvg(uml, opts) {
  const cacheKey = `${opts.server}/${opts.format}#${opts.preamble}#${uml}`
  const hit = cache.get(cacheKey)
  if (hit) return hit

  const encoded = encode64(deflateRawSync(uml, { level: 9 }))
  const url = `${opts.server}/${opts.format}/${encoded}`
  let body
  try {
    body = execFileSync("curl", ["-fsSL", "--max-time", String(Math.ceil(opts.timeoutMs / 1000)), url], {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: opts.timeoutMs,
    })
  } catch (err) {
    throw new Error(
      `[quartz-plantuml-svg] PlantUML render failed for ${url} — is the server reachable from the build machine? ${err}`,
    )
  }
  if (!body.includes("<svg")) {
    throw new Error(`[quartz-plantuml-svg] PlantUML returned no SVG for a diagram: ${body.slice(0, 200)}`)
  }
  cache.set(cacheKey, body)
  return body
}

/**
 * Per-diagram override comment: a line like
 *     ' direction: top-down
 * (single-quote PlantUML comment) disables the preamble's `left to right
 * direction` for this one fence and is stripped from the source.
 */
function applyPreambleOverrides(uml) {
  let disableDirection = false
  const kept = uml
    .split("\n")
    .filter((l) => {
      const m = l.match(/^'?\s*direction:\s*(\S+)/)
      if (!m) return true
      if (m[1] === "top-down") disableDirection = true
      return m[1] !== "top-down"
    })
    .map((l) => (disableDirection ? l.replace(/^\s*left to right direction\s*$/, "") : l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
  return { uml: kept, disableDirection }
}

/**
 * Quartz transformer: replaces ```plantuml / ```puml fences with the inlined
 * SVG fetched from a PlantUML server at BUILD time. Clicking a diagram opens
 * it at full size in a new tab. No <img> tags, no runtime server dependency,
 * diagram sources never reach the published site.
 */
export function PlantumlSvg(userOptions = {}) {
  const opts = { ...defaultOptions, ...userOptions }

  function inlineSvg(uml) {
    const { uml: overridden, disableDirection } = applyPreambleOverrides(uml)
    let preamble = opts.preamble
    if (disableDirection) {
      preamble = preamble
        .split("\n")
        .filter((l) => !l.includes("left to right direction"))
        .join("\n")
    }
    let full
    if (/^\s*@startuml/m.test(overridden)) {
      full = overridden.replace(/@startuml/, preamble ? `@startuml\n${preamble}` : "@startuml")
    } else {
      full = `@startuml\n${[preamble, overridden].filter(Boolean).join("\n")}\n@enduml`
    }
    const svg = normalizeSvg(renderSvg(full, opts))
    return `<div class="plantuml-svg" title="Click to open full size in a new tab">${svg}</div>`
  }

  return {
    name: "plantuml-svg",
    userOptions: opts,

    markdownPlugins() {
      return [
        () => (tree) => {
          visit(
            tree,
            "code",
            (node, index, parent) => {
              if (!parent || (node.lang !== "plantuml" && node.lang !== "puml") || !node.value) return
              parent.children[index] = { type: "html", value: inlineSvg(node.value) }
            },
          )
        },
      ]
    },

    externalResources() {
      return {
        css: [
          {
            content: `
              .plantuml-svg { max-width: 100%; overflow-x: auto; margin: 1.5em 0; cursor: pointer; }
              .plantuml-svg svg { max-width: 100%; max-height: 36rem; width: auto; height: auto; display: block; margin: 0 auto; }
            `,
            inline: true,
          },
        ],
        js: [
          {
            script: `
              (function () {
                if (window.__plantumlNewTab) return
                window.__plantumlNewTab = true
                document.addEventListener('click', (e) => {
                  const t = e.target.closest && e.target.closest('.plantuml-svg')
                  if (!t) return
                  e.preventDefault()
                  const svg = t.querySelector('svg')
                  if (!svg) return
                  const doc = '<!doctype html><html><head><meta charset="utf-8"><title>PlantUML diagram</title>' +
                    '<style>html,body{margin:0;height:100%}body{display:flex;align-items:center;justify-content:center;background:#161618}' +
                    'svg{max-width:98vw;max-height:98vh;width:auto;height:auto;display:block}</style></head><body>' +
                    svg.outerHTML + '</body></html>'
                  const blob = new Blob([doc], { type: 'text/html' })
                  const url = URL.createObjectURL(blob)
                  const w = window.open(url, '_blank', 'noopener')
                  if (!w) URL.revokeObjectURL(url)
                })
              })()
            `,
            contentType: "inline",
            loadTime: "afterDOMReady",
          },
        ],
      }
    },
  }
}

export default PlantumlSvg
