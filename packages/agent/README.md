# @kreoda/agent — headless AI-first CAD

This package is the official headless client of the same OCCT/OCAF core used by
Desktop and Quest. It adds:

- **KML 1** — declarative B-Rep modelling with semantic selectors and mandatory
  assertions (`src/kml`, docs in `../../docs/kml-spec.md`).
- **Workspace** — one session/project, atomic evaluations, incremental edits,
  checkpoints, export/render/inspect/validate/print (`src/api/workspace.ts`).
- **MCP** — 5 progressive tools over stdio (`src/mcp/server.ts`).
- **Quality** — deterministic B-Rep/mesh validation, FDM checks, independent
  export verification (`src/quality`).
- **Render** — CPU PNG and SVG blueprint, no GPU/Electron (`src/render`).
- **Agent** — budgeted OpenAI-compatible loop with requirement compliance
  (`src/agent`), plus a 50-task benchmark (`src/bench`).

## Build

```bash
node ../../node_modules/typescript/bin/tsc -p tsconfig.json
node bin/kreoda.mjs spec
```

Node 22+ and the native `kreoda-core` are required. Set `KREODA_CORE` when it is
not in the repo build layout.

## Try

```bash
node bin/kreoda.mjs eval examples/enclosure.kml \
  --project /tmp/enclosure.icad --out /tmp --json
node bin/kreoda.mjs inspect /tmp/enclosure.icad summary --json
node bin/kreoda.mjs print-check /tmp/enclosure.icad --visual /tmp/print.png --json
node bin/kreoda.mjs render /tmp/enclosure.icad --out /tmp/blueprint.svg --blueprint
node bin/kreoda.mjs mcp --project /tmp/enclosure.icad --workdir /tmp
```

Limits: external threads are a declared square-thread approximation; internal
threads are not implemented; gear flanks are a declared trapezoidal
approximation; blueprint HLR is raster-approximate.
