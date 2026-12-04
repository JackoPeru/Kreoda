# Kreoda vs Forma — capability matrix (2026-12-04)

Sources: Forma's public `README.md` at `wrong-nebula/forma` (vendor-published
claims, accessed 2026-12-04) and Kreoda's own code/tests/benchmark in this
repository. Forma is GPL-3.0-or-later; **no Forma source, parser, grammar or
implementation is used or derived here**. This matrix compares architecture and
verified capabilities, not marketing numbers.

## Geometry and modelling

| Capability | Kreoda (this work) | Forma (public claim) |
|---|---|---|
| Canonical representation | OCCT 8.0.1 B-Rep + OCAF/TNaming, feature DAG | pure-Rust polyhedral mesh kernel |
| Analytic STEP | yes: planes, cylinders, cones, tori, B-splines preserved | no analytic cylinders/NURBS; faceted STEP per README |
| Parametric history | yes: typed features, expressions, undo, save/reopen | mesh snapshots/transactions, not a CAD feature tree |
| Sketch constraints | native PlaneGCS sketches and dimensions | not a constraint solver in the advertised pipeline |
| Booleans | OCCT, exact B-Rep | BVH mesh CSG, watertight manifold |
| Fillet/chamfer/shell | native B-Rep features | mesh bevel/shell |
| Revolve/loft/sweep | native surface/solid features (not all exposed in KML 1) | pipe/loft/sweep in Forma-Pipe |
| Helical thread | native swept helical B-Rep with ISO metric basic-profile geometry + external/internal square-thread helpers; ISO tolerance classes not modeled | advertised `thread` (vendor claim) |
| Assemblies | native mates/concentric/distance/angle | spatial constraints (`on`, `align`), clearance |
| Persistent topology | OCAF/TNaming + semantic role fallback | mesh semantic selectors |
| Import/export | ICAD, STEP, STL, 3MF, OBJ, glTF/GLB | GLB/OBJ/STL import; GLB/STEP/3MF/STL/OBJ/SVG/PNG export |
| Headless | yes: native sidecar + Node CLI/MCP, no Electron/GPU | yes: native/WASM single binary |
| Binary/RAM footprint | OCCT runtime (tens of MB) | ~1.7 MB native, ~6–14 MB RSS (claim) |
| Cold-start speed | kernel-bound; 50-task suite median ≈0.2 s/task on this host | ~15 ms 8-model CSG suite (claim) |

## Agent interface

| Capability | Kreoda | Forma |
|---|---|---|
| Declarative language | original KML 1 (this work), typed/validated, EBNF + GBNF | Forma-Pipe |
| MCP tools | 5 (`model`, `inspect`, `transaction`, `export`, `spec`) | 4 (`eval`, `inspect`, `tx`, `export`) |
| MCP schema size | **976 `kreoda-proxy-v1` tokens** (not a BPE tokenizer; explicit id) | 900 `o200k` tokens (claim) |
| Progressive docs | `spec` index + on-demand topics | `spec` + docs |
| Transaction scope | one KML program = one native undo group; begin/commit across calls | transactional snapshots |
| Semantic selectors | OCAF persistent IDs, explicit empty/ambiguous errors | mesh semantic selectors |
| Deterministic validation | B-Rep, thickness, interference, bbox/volume, mesh, export round-trip | mesh invariants + lint |
| Incremental edits | `set feature.param`, native DAG regeneration, stable IDs | delta-first observe/edit |
| GPU-free render | CPU PNG (single/four-view/section/wireframe/xray), SVG blueprint | pure-Rust PNG/SVG |
| 3D print | profiles, overhang/bridge, walls, bed, stability estimate, visual map | `forma-print` is a contributed blueprint, not core README claim |

## Benchmarks

| Evidence | Kreoda result | Status |
|---|---|---|
| Kernel benchmark, 50 original tasks, 2 holdout | **50/50 pass**, holdout 2/2, Windows 11, OCCT 8.0.1 | measured, reproducible via `kreoda bench kernel` |
| Independent expectations | analytic volumes/bboxes/feature counts declared in `tasks.ts`; exports parsed independently and re-imported in a fresh core process | measured |
| Native regression | 457/457 CTest (including the new visibility regression) | measured |
| Managed client regression | 479/479 (.NET SessionClient/ModelingAgent/HermesBridge/Benchmark) | measured |
| Agent benchmark | **BLOCKED**: no LLM endpoint/credentials on this host | not run; no result claimed |
| Ubuntu Server | **BLOCKED**: no WSL distro or Docker on this host | not run |
| Forma head-to-head | **not run** (would require Forma build + same models/budgets) | not claimed |

## Honest conclusion

- Kreoda is stronger where exact analytic B-Rep, parametric history, persistent
  topology, constraints, verified STEP and deterministic engineering checks
  matter.
- Forma is stronger where tiny binary/RAM footprint, very fast mesh CSG,
  single-turn token efficiency, helical threads and mature mesh craftsmanship
  lint matter.
- Kreoda's agentic superiority is **not demonstrated**. It has a smaller/compact
  interface and measured kernel reliability, but the live agent benchmark and
  same-model comparison are open gates.
