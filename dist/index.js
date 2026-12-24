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
 * Quartz transformer: replaces ```plantuml / ```puml fences with the inlined
 * SVG fetched from a PlantUML server at BUILD time. No <img> tags, no runtime
 * server dependency, diagram sources never reach the published site.
 */
export function PlantumlSvg(userOptions = {}) {
  const opts = { ...defaultOptions, ...userOptions }

  function inlineSvg(uml) {
    let full
    if (/^\s*@startuml/m.test(uml)) {
      full = uml.replace(/@startuml/, opts.preamble ? `@startuml\n${opts.preamble}` : "@startuml")
    } else {
      full = `@startuml\n${[opts.preamble, uml].filter(Boolean).join("\n")}\n@enduml`
    }
    return `<div class="plantuml-svg">${renderSvg(full, opts)}</div>`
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
              .plantuml-svg { max-width: 100%; overflow-x: auto; margin: 1.5em 0; cursor: zoom-in; }
              .plantuml-svg svg { max-width: 100%; height: auto; display: block; margin: 0 auto; }
              .plantuml-zoom-overlay { position: fixed; inset: 0; background: rgba(0,0,0,.88); z-index: 99999; display: none; align-items: center; justify-content: center; cursor: zoom-out; }
              .plantuml-zoom-overlay .plantuml-zoom-inner { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; }
              .plantuml-zoom-overlay svg { max-width: 96vw; max-height: 96vh; }
            `,
            inline: true,
          },
        ],
        js: [
          {
            script: `
              (function () {
                if (window.__plantumlZoom) return
                window.__plantumlZoom = true
                const overlay = document.createElement('div')
                overlay.className = 'plantuml-zoom-overlay'
                overlay.innerHTML = '<div class="plantuml-zoom-inner"></div>'
                document.body.appendChild(overlay)
                const inner = overlay.firstElementChild
                let scale = 1, tx = 0, ty = 0, drag = null, moved = 0
                function apply() { inner.style.transform = \`translate(\${tx}px,\${ty}px) scale(\${scale})\` }
                function open(svg) {
                  inner.innerHTML = ''
                  inner.appendChild(svg.cloneNode(true))
                  scale = 1; tx = 0; ty = 0
                  overlay.style.display = 'flex'
                  apply()
                }
                document.addEventListener('click', (e) => {
                  const t = e.target.closest && e.target.closest('.plantuml-svg')
                  if (t) {
                    const svg = t.querySelector('svg')
                    if (svg) open(svg)
                    return
                  }
                  if (moved > 5) { moved = 0; return } // click at the end of a drag: pan, not close
                  overlay.style.display = 'none'
                })
                document.addEventListener('keydown', (ev) => { if (ev.key.startsWith('Esc')) overlay.style.display = 'none' })
                overlay.addEventListener('wheel', (e) => {
                  e.preventDefault()
                  const f = e.deltaY < 0 ? 1.2 : 1 / 1.2
                  const ns = Math.min(10, Math.max(0.5, scale * f))
                  const r = inner.getBoundingClientRect()
                  const cx = e.clientX - r.left, cy = e.clientY - r.top
                  tx = cx - (cx - tx) * (ns / scale)
                  ty = cy - (cy - ty) * (ns / scale)
                  scale = ns
                  apply()
                }, { passive: false })
                overlay.addEventListener('mousedown', (e) => { if (e.button === 0) { drag = { x: e.clientX, y: e.clientY }; moved = 0; e.preventDefault() } })
                document.addEventListener('mousemove', (e) => { if (drag) { moved += Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y); tx += e.clientX - drag.x; ty += e.clientY - drag.y; drag = { x: e.clientX, y: e.clientY }; apply() } })
                document.addEventListener('mouseup', () => { drag = null })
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
