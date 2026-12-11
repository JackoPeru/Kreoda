# Phase 17 — AI-first headless CAD architecture

## Result

Kreoda now has an official headless AI layer (`packages/agent`, `@kreoda/agent`)
that speaks to the existing authoritative OCCT/OCAF core through the same
framed JSON protocol used by Desktop. The layer adds KML, semantic inspection,
deterministic validation, CPU rendering, FDM checks, verified interchange, MCP,
a CLI and a budgeted autonomous loop. It does **not** add a second CAD engine
and does not change the canonical B-Rep model.

```
     Desktop (Electron/React/Three)      Quest (Unity/MR)      External agents
                    \                         |                    /
                     \                        |                   /
                      ---- typed commands / session protocol -----
                                          |
                             headless agent package
                    KML -> runtime -> transactional commands
                    inspect / validate / render / print / export
                    MCP (stdio) / CLI / autonomous loop
                                          |
                    framed JSON + FlatBuffers mesh (protocol 1)
                                          |
                    kreoda-core: OCCT 8.0.1 / OCAF / TNaming
                    feature graph / transactions / undo / persistence
```

## Non-negotiable invariants retained

- **B-Rep is canonical.** KML compiles to `CreateBox`, `CreateExtrude`,
  `CreateHole`, `CreateFillet`, `CreateBoolean`, etc. Mesh data is derived for
  rendering, verification and export only.
- **OCAF/TNaming identity.** Selectors resolve through `findFaces`/`findEdges`
  and persistent IDs; KML never stores face/edge indices.
- **Feature graph and parameters.** Incremental edits use
  `SetFeatureParameter`; dependent features regenerate through the existing DAG.
- **Transactions and undo.** A KML program is one native transaction. A failed
  command or mandatory assert rolls back every joined operation (one undo
  group); `transaction begin/commit/rollback` exposes the same semantics across
  several MCP calls.
- **Renderer separation.** The headless renderer consumes the core's derived
  mesh and lives entirely in Node; the core never knows Three.js/PNG/SVG.
- **Desktop/Quest compatibility.** No Desktop/Quest source was replaced. The
  core protocol additions are append-only commands 65 `SetFeatureVisibility`
  (hide consumed tools/instances) and 66 `CreateThread` (native swept helical
  thread); protocolVersion stays 1 and Desktop ignores unknown metadata.

## New components

| Path | Responsibility |
|---|---|
| `packages/agent/src/core/` | framed core client, transaction queue, FlatBuffers MeshUpdate reader, binary discovery |
| `packages/agent/src/kml/` | original lexer/parser/AST/static validator/runtime and semantic lowering |
| `packages/agent/src/geometry/` | semantic selectors, face frames, displayed-solid and aggregate metrics |
| `packages/agent/src/api/workspace.ts` | one-document session, state, checkpoints, eval, export, render, inspect, print |
| `packages/agent/src/quality/` | B-Rep/mesh validation, FDM checks, independent export verification |
| `packages/agent/src/render/` | CPU z-buffer PNG, four-view, section/wireframe/xray, SVG blueprint |
| `packages/agent/src/mcp/` | official stdio MCP server (5 progressive tools) |
| `packages/agent/src/agent/` | OpenAI-compatible provider, budgeted loop, requirement/compliance engine |
| `packages/agent/src/bench/` | 50-task kernel suite + agent harness |
| `packages/agent/src/cli.ts` | headless CLI (`kreoda`) |

## Data flow of a model call

1. `compileKml` lexes/parses and rejects unknown names, operations, selectors and
   malformed scripts before touching native state.
2. `KmlRuntime` opens one native transaction.
3. Constructors and pipeline operations issue typed commands with deterministic
   feature IDs. Selectors are resolved at the current tip and compiled to
   persistent IDs. Booleans/patterns/moves hide consumed tool bodies/features.
4. Assertions call native B-Rep queries (`validateFeature`, `measureVolume`,
   `measureMinimumThickness`, `measureDistance`, `measureInterferences`, …).
5. Any failed mandatory assertion throws; the native transaction is rolled back.
6. On save, the core writes KML symbols, labels, signatures and hidden tools
   into the ICAD manifest and publishes it atomically with the OCAF document.
   The loader can migrate legacy sidecars on the next save. A failed disk
   publish is reported separately from the commit in memory.
7. Export requests run after commit. A standalone export error can be reported
   after the model transaction has committed. Independent parsing and fresh
   core re-import still verify successful exports. Render requests use the
   derived tessellation on CPU.

## Token and tool strategy

- 5 MCP tools, compact schema; measured 976 `kreoda-proxy-v1` tokens (not a BPE
  tokenizer; the explicit tokenizer id is reported by `kreoda spec`).
- One KML program per model call can create dozens of features and asserts.
- `inspect` returns only the requested scope and truncates at 200 entities.
- Incremental edits are `set x.param = value`, not a full script replay.
- Errors carry a code, line/column, candidates and measured/required values so a
  small local model can correct without a second discovery call.
- Progressive docs: `spec` index, then one topic on demand.

## Rendering and 3D print

The renderer is a deterministic CPU rasterizer (no GPU, no Electron). It loads
the derived mesh per displayed solid, applies an orthographic camera, z-buffer,
Lambert shading, B-Rep edge polylines, section clipping, exploded offsets and
highlight/bridge/overhang masks, and encodes PNG with Node zlib. Blueprints are
SVG with raster hidden-line removal and bounding dimensions; the approximation
is printed on the sheet.

`Kreoda Print` distinguishes exact, heuristic and estimate facts:

- exact: bed fit, sampled B-Rep minimum thickness, B-Rep volume, interference,
  export round-trip;
- heuristic: overhang/bridge areas, shell components, tipping stability;
- estimate: solid mass from material density (no infill), never a structural
  safety claim.

## What is intentionally not claimed

- No live LLM benchmark was run because no endpoint/credentials were available.
- The Linux/Ubuntu build was not executed because this host has no WSL distro or
  Docker; source/build instructions are provided and the gate remains open.
- `thread(...)` performs a native swept helical B-Rep sweep with ISO metric basic-profile geometry and ISO-derived flats and depths; `threaded_rod`/
  `threaded_hole` are faster square-thread helpers. Exact 60-degree flanks are covered by a profile-wire regression test; tolerance classes and rounded roots remain open.
- Surface extrude/revolve/loft/sweep/offset/trim/extend/thicken are exposed in
  KML 1 and covered by dedicated end-to-end tests; surface sew also has a dedicated end-to-end test (open and solid modes).
- The standalone MCP owns a headless document; live Desktop/Quest co-editing
  continues to use the existing authenticated session bridge.
