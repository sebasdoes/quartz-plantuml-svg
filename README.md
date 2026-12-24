# quartz-plantuml-svg

Quartz 5 transformer plugin that renders ` ```plantuml `/ ` ```puml ` fences to **inlined SVG at build time** via a PlantUML server.

Unlike the common `<img src="…/svg/…">` proxy pattern (e.g. quartz-plugins/quartz-plantuml), this plugin fetches the rendered SVG during the **build** and inlines it into the page:

- sources are consumed on the build machine and never appear in the published site
- visitors need no access to a PlantUML server
- the server only has to be reachable from CI/the build machine (`localhost:8080` in a GitHub Actions runner works well)

A render failure fails the build loudly (no silent broken images).

## Install

```sh
npx quartz plugin add github:sebasdoes/quartz-plantuml-svg
```

## Usage

```yaml
plugins:
  - source: github:sebasdoes/quartz-plantuml-svg
    enabled: true
    options:
      server: http://127.0.0.1:8080
      format: svg
      preamble: |
        skinparam backgroundColor transparent
        skinparam monochrome reverse
```

The build machine must run a PlantUML server (e.g. `plantuml/plantuml-server:jetty`) on that URL. `preamble` is prepended to every diagram — handy for dark-mode-friendly skinparams.

Options: `server` (default `http://127.0.0.1:8080`), `format` (`svg`), `preamble`, `timeoutMs` (default 20000).

## License

MIT. Encoding helper logic follows the public PlantUML text-encoding spec.
