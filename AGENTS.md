# Kreoda — agent instructions

Kreoda is a hybrid CAD system: Electron/React/Three.js clients, a Unity Quest
client and AI agents all operate the same C++17 OCCT 8.0.1 B-Rep core through
typed commands and transactions. The AI-first headless layer is
`packages/agent` (`@kreoda/agent`).

## Read first

- `KREODA_ARCHITECTURE_AND_BUILD_SPEC.md` — non-negotiable architecture.
- `docs/kml-spec.md` — KML 1 language.
- `docs/phase-17-ai-first-headless-architecture.md` — headless layer.
- `docs/grammar/kml.ebnf` / `docs/grammar/kml.gbnf` — formal/constrained grammar.
- `docs/skills/kreoda-cad/SKILL.md` — modelling playbook.

## Non-negotiable rules

1. OCCT B-Rep is the only authoritative geometry. Meshes are derived.
2. Never persist face/edge indices. Use OCAF/TNaming persistent IDs and semantic
   selectors.
3. UI/CLI/MCP/AI never own CAD state; they issue typed commands to the core.
4. Every mutation is transactional and undoable. A failed assert rolls back.
5. Do not build a second CAD engine or a private AI geometry path.
6. Do not copy GPL Forma code, parser, grammar or derived implementation.
7. Do not weaken tests, fake measurements or claim unrun benchmarks.

## Build and test

```bash
# Native core (Windows example)
cmake -S native/kreoda-core -B native/kreoda-core/build \
  -DCMAKE_TOOLCHAIN_FILE=<vcpkg>/scripts/buildsystems/vcpkg.cmake \
  -DVCPKG_TARGET_TRIPLET=x64-windows-release -DCMAKE_BUILD_TYPE=Release
cmake --build native/kreoda-core/build --config Release

# AI layer
node node_modules/typescript/bin/tsc -p packages/agent/tsconfig.json
node --test --test-concurrency=1 packages/agent/dist/test/

# Existing regressions
ctest -C Release --output-on-failure -j 4     # from build-tests dir
node scripts/run-dotnet-tests.mjs
```

Headless CLI: `node packages/agent/bin/kreoda.mjs <command>`. MCP:
`node packages/agent/bin/kreoda.mjs mcp --project model.icad --workdir .`.
Set `KREODA_CORE` when the core is not in the repo build layout.
Use `mcp --relay URL --workdir DIR` with a trusted-device identity for an
existing Desktop document. See [headless installation](docs/headless-install.md)
and [MCP configurations](clients/mcp/README.md).

## Code map

- `native/kreoda-core/` — authoritative core. Commands are in
  `src/protocol/dispatcher.{h,cpp}`, session queries in
  `src/protocol/session_geometry.cpp`. Add new native behaviour with a test.
- `packages/agent/src/kml/` — KML lexer/parser/compile/runtime.
- `packages/agent/src/geometry/` — selectors and model metrics.
- `packages/agent/src/api/workspace.ts` — the single headless session API.
- `packages/agent/src/mcp/server.ts` — 5-tool MCP stdio server.
- `packages/agent/src/quality/` — validation, print, export verification.
- `packages/agent/src/render/` — CPU PNG/SVG.
- `packages/agent/src/bench/` — 50 tasks and runners.
- `apps/desktop/`, `clients/quest-unity/`, `clients/session-dotnet/` — existing
  Desktop/Quest/managed clients; do not break their contracts.

## Modelling conventions

- KML is Z-up: `box(width, depth, height)`, mm default.
- Use semantic selectors (`edges.vertical`, `faces.top`, `holes(d=8)`), not
  indices.
- Put all hard requirements in `assert` in the same program as the geometry.
- Prefer one model call over many; use `inspect` only for uncertainty.
- Incremental edits: `set feature.param = value`.
- Exports are only successful after `verifyExport` checks pass.

## Adding a native command

1. Append the id in `dispatcher.h` and `schemas/cad_protocol.fbs` (never reorder).
2. Implement the feature with OCCT, validation and honest failure.
3. Add a gtest that checks exact geometry/transaction/undo and a negative case.
4. Expose it through KML only if it can preserve history; otherwise document it
   as a CLI/service-only capability.
5. Rebuild and run CTest + AI-layer tests.

## Reporting

Every diagnostics entry must be stable and useful: code, severity, feature or
entity, measured value, required value, and a correction suggestion when known.
Separate exact B-Rep facts, heuristics and estimates. A valid solid is not
automatically compliant with the user request.
