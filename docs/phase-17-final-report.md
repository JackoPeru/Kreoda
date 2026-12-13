# Phase 17 — final technical report

Date: 2026-12-05 - Windows 11 x64 - OCCT 8.0.1 - Node 26.12.1 - .NET 10.0.404
Verification commit: `399050c`; earlier implementation commits include
`bc7cf46`, `365760c`, `dd79312`, `158c766`, `d32d28d`.

## 1. What was delivered

| Deliverable | Location | Status |
|---|---|---|
| Headless AI package | `packages/agent/` | implemented, built |
| KML language | `packages/agent/src/kml/`, `docs/kml-spec.md` | implemented |
| Formal grammar | `docs/grammar/kml.ebnf` | delivered |
| Constrained decoding grammar | `docs/grammar/kml.gbnf` | delivered |
| Semantic selectors | `packages/agent/src/geometry/selectors.ts` | implemented |
| Native visible-feature + thread commands | commands 65/66 in core protocol + 8 gtests | implemented |
| MCP server | `packages/agent/src/mcp/server.ts`, 5 tools | implemented, protocol-tested |
| CLI | `packages/agent/src/cli.ts`, `bin/kreoda.mjs` | implemented |
| Validation | `packages/agent/src/quality/validate.ts` | implemented |
| FDM checks | `packages/agent/src/quality/print.ts` | implemented |
| Export verification | `packages/agent/src/quality/export.ts` | implemented |
| CPU rendering/blueprint | `packages/agent/src/render/` | implemented |
| Autonomous loop | `packages/agent/src/agent/` | four live matched pilot candidates verified |
| Kernel benchmark | `packages/agent/src/bench/tasks.ts` | 50/50 tasks; 2/2 holdouts |
| Paired agent benchmark | `scripts/bench-compare-cad.mjs` | runnable with resume, independent verification and slicer integration |
| Benchmark artifacts | `docs/benchmarks/kernel-2026-12-04/` | raw JSON/Markdown/logs |
| Agent skill | `docs/skills/kreoda-cad/SKILL.md` | delivered |
| Agent instructions | `AGENTS.md` | delivered |
| LLM index | `llms.txt` | delivered |
| MCP configs | `clients/mcp/` | Claude, Codex, Hermes, generic provider |
| Architecture update | `docs/phase-17-ai-first-headless-architecture.md` | delivered |
| Comparison matrix | `docs/kreoda-vs-forma.md` | delivered |
| Acceptance gates | `docs/phase-17-acceptance-gates.md` | delivered |
| Install guide | `docs/headless-install.md` | delivered |

## 2. Verification evidence

### AI layer (`packages/agent`)

```
node --test --test-concurrency=1 packages/agent/dist/test/
tests 22 · pass 22 · fail 0
```

Covers frame/mesh decoding, exact box volume, filleted/shelled enclosure,
mandatory-assert rollback, incremental hole edit with stable ID, STL export
verification + PNG, semantic top-face selector, KML syntax/validator, MCP
initialize/tools/model/inspect/transaction, print/mesh heuristics, requirement
extraction, a scripted autonomous loop, and an OpenAI-compatible HTTP agent
loop against a local mock endpoint.

### Native kernel

```
ctest --test-dir native/kreoda-core/build-tests -C Release -j 4
100% tests passed out of 458 · 35.04 s
```

Includes 2 FeatureVisibility tests, 6 Thread tests and the prior 450 OCCT suites.

### Existing managed clients

```
node scripts/run-dotnet-tests.mjs
SessionClient 204/204
ModelingAgent 94/94
HermesBridge 148/148
ModelingBenchmark 33/33
total 479/479, failed 0
```

### Desktop + protocol regression

```
NODE_OPTIONS=--localstorage-file=<temp> pnpm --filter @kreoda/desktop exec vitest run --no-file-parallelism
Test Files 103 passed · Tests 688 passed
```

```
@kreoda/protocol: 75/75
@kreoda/command-schema: 34/34
```

The Desktop run used Node 26's explicit `--localstorage-file`; without it the
Node environment has no `localStorage` and four legacy tests fail for
environment reasons, not application reasons. `--no-file-parallelism` prevents
those legacy tests from sharing one localStorage file.

### Kernel benchmark

```
kreoda bench kernel --out docs/benchmarks/kernel-2026-12-04
50/50 passed · holdout 2/2 · 100.0%
```

Categories: primitives, containers, household, mechanical, assemblies, curves,
incremental, correction, printing, interop, integration. Baseline 7/50 during
development exposed real bugs (Z-up box mapping, hidden tool bodies, incremental
label refresh, gear bore feature, snap hook profile); they were fixed and the
suite re-run. The final task set was not weakened.

Key per-task evidence: analytic volume/bbox checks, mandatory KML asserts, B-Rep
validity, manifold derived mesh, ≤2% mesh/B-Rep volume agreement, independent
export parse + fresh-kernel re-import, print checks, stable IDs after edits.

### Examples exercised end-to-end

- `enclosure.kml`: 110×70×35, 4 mm vertical fillets, 2.5 mm shell, four bottom
  holes, STEP export 8/8 checks, 4-view PNG, printed checks (0 errors, 1 warning,
  2 info), SVG blueprint.
- `bracket.kml`: L-profile extrusion, 2 holes, STEP + STL 8/8 checks, PNG.
- `gear.kml`: 24-tooth gear, 8 mm bore, STEP 8/8 checks, PNG.
- MCP raw client: initialize, tools/list (5), spec, model (atomic), inspect
  (volume 24000), transaction status.
- December 12 portable Windows runtime: evaluated and reopened the enclosure
  and gear projects, rendered six PNG views and generated an enclosure SVG.
  FreeCAD 1.1.1 independently reopened both STEP files as valid single solids.
- December 13 portable Windows runtime: the `f958e1a` Agent build used its
  bundled native executable from a separate working directory. A failed
  40 mm height assertion reported the actual 20 mm. The prior ICAD reopened
  and retained its original SHA-256. The local Agent suite passed 68/68 and
  the kernel benchmark passed 50/50, including both holdouts. Kernel report
  SHA-256 `944DE2B770E4A7B85E39E3D8C5B8B87C6AEFD12BB24387D2C2C2DC8F620D7234`.
- A separate official MCP SDK session sent a single `model` call with the
  enclosure KML and `analyze: true`. It committed the B-Rep after all seven
  assertions passed, returned dimensions and measured wall thickness of 2.5 mm,
  generated four shaded views plus wireframe and X-ray PNGs, and wrote a
  verified STEP. FreeCAD independently reopened the STEP as one valid
  110 × 70 × 35 mm solid.

### Quest software regression

Unity `6000.3.25f1` passed 340/340 EditMode tests at `dad2ad4`, including
connection (41), Home (25), display (26) and scene (5) suites. The connection
tests use the production Unity client, a controlled loopback server and archived
OCCT mesh data.

The full December 13 EditMode suite passed 340/340 on the APK commit
`3695c51`. An initial run used a temporary directory that produced an example
278-character anchor write path and reported 21 storage-related test
failures. The retry used a shorter temporary directory and exited zero.
Passing XML SHA-256
`B6121855B791C56868FF6F11E91B219818A8397EF95E9F7A14A229AD94370C2E`.

Build the managed plugins with `scripts/build-quest-managed.mjs`, then copy
them into the test project's `Assets/Plugins/Kreoda.Managed`. Point
`KREODA_DESKTOP_PACKAGE` at a Desktop `package.json` from which Node can resolve
`ws`, create the checkout's `.codex/tmp` directory and use a short writable
temporary path. Run Unity with `-batchmode -nographics -runTests -testPlatform
EditMode -testResults <absolute-xml-path>` against `clients/quest-unity`.

Unity also built the Android ARM64 APK from `3695c51`. The build completed
with zero errors and 35 warnings. Android Build Tools 36.0.0 confirmed the
`com.kreoda.quest` package, target SDK 36, `arm64-v8a` and a valid APK v2
signature. The 44,407,233-byte APK had SHA-256
`27aa5a9bbed0f64a0a7b63507e2dbd0e4859bbe8aee4e481dc0b63fb77e171b7`.

## 3. Architecture outcome

- B-Rep/OCAF remains authoritative; no mesh authority, no second CAD engine.
- Every KML operation lowers to the existing typed command system.
- A model call is one native transaction; failed asserts roll back.
- Incremental edits use native parameter rebuild and stable persistent IDs.
- Selectors are semantic/persistent, not indices.
- API surface: 5 MCP tools + CLI; no geometric command explosion.
- Native protocol additions are append-only commands 65 `SetFeatureVisibility`
  and 66 `CreateThread`, protocolVersion unchanged. Visibility hides consumed
  tools/instances; thread performs a swept helical B-Rep with ISO metric basic-profile geometry.
- Desktop/Quest code was not replaced; managed contracts still pass.

## 4. Residual limits and open gates

1. **Live agent benchmark**. Flash Next Autonomous completed two matched
   pilot attempts per engine on December 12. The 50-task launch then received
   HTTP 429 before any candidate made a CAD call. At `4f14a99`, the new full
   run paused on HTTP 429 before the first candidate. Subsequent resumes
   reached 298 of 300 candidates. On December 13 the first of the final
   two gearbox candidates received HTTP 429. Full-suite Pass@1 and Pass@3
   remain open.
   [Raw pilot results](benchmarks/paired-pilot-2026-12-12.json),
   [partial results and method](kreoda-vs-forma.md).
2. **Ubuntu Server**: Ubuntu 24.04 CI passed the no-display OCCT and Agent
   tests, kernel holdouts, benchmark resume regression and the relocated x64
   package at `cf1d0ad`. Both Windows and Ubuntu ran the empty-scene scoring
   and checkpoint regressions at that commit.
   [Ubuntu workflow and artifact](https://github.com/JackoPeru/Kreoda/actions/runs/49028202673),
   [Windows workflow](https://github.com/JackoPeru/Kreoda/actions/runs/49028202703).
3. **External MCP clients**: Codex ran direct MCP calls. Claude Code and
   Hermes Agent ran local scripted tool-selection sessions. All three
   created and inspected a real OCCT solid. These sessions verified the
   client integrations and did not invoke the production Hermes gateway.
4. **Live Desktop/Quest co-editing**: the authenticated Desktop relay passed
   staged isolation, atomic commit, peer publication and grouped Undo with
   the real Quest client running in Unity Editor. Unity observed native
   mesh uploads at revisions 1–3 and a return to one mesh after Undo at
   revision 4. Both integration-test runners exited zero. Physical Quest
   execution remains open.
5. **Helical threads**: native `thread(...)` performs a swept helical B-Rep
   with ISO metric basic-profile geometry, ISO-derived flats and depths; a native section test verifies the crest advances one turn
   per pitch. `threaded_rod`/`threaded_hole` remain faster square-thread helpers.
   Exact 60-degree flanks are covered by a profile-wire regression test; the ISO basic-profile thread requirement is met. Tolerance classes and rounded roots remain out of scope.
6. **KML surface operations**: `surface_extrude`, `surface_revolve`,
   `surface_loft`, `surface_sweep`, `surface_offset`, `surface_sew`,
   `surface_trim`, `surface_extend` and `surface_thicken` are now lowered to the
   native surface commands. Surface loft, sweep, offset, trim and extend have a
   dedicated KML end-to-end test; extrude/thicken has its own; sew is covered in open and solid modes.
7. **Forma head-to-head**: the real-model pilot and scripted harness runs have
   independent geometry results. A scripted HTTP 429 test resumed against both
   real engines and verified both solids. Bambu Studio sliced both engines'
   F41 and F42 results with support disabled and enabled, yielding eight G-code
   files. The F42 claims matched the slicer observations. A supplemental
   FreeCAD check measured 3 mm in all sampled wall and floor sections of the
   two scripted F41 shells. The full matched autonomous run and automated
   F41 scoring remain open.
   [Comparative report](kreoda-vs-forma.md)
8. **Hardware**: hidden Windows Desktop E2E passed. The headset was unavailable
   to ADB during the follow-up.
9. **Blueprint HLR**: raster-approximate, labelled on the sheet.
10. **Print**: overhang/bridge/stability are heuristics; infill, warpage,
    strength and slicer-specific behavior are not simulated.

## 5. Verdict

**GO** for the implemented headless AI layer and kernel reliability.

**NO-GO** for full mission acceptance. The matched autonomous suite and
physical Quest verification remain open.
[Acceptance gates](phase-17-acceptance-gates.md)
