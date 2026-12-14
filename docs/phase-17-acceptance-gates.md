# Phase 17 — acceptance gates (GO / NO-GO)

Date: 2026-12-05. Host: Windows 11 x64, OCCT 8.0.1, Node 26.12.1, .NET 10.0.404.
Implementation commits: 399050c, 545be3c, 41c1354.
A claim is listed as PASS only with a command/run in this session.

## Follow-up — 2026-12-11

- Ubuntu 24.04, commit `5f294e15`: real OCCT build and self-test, 456/456
  native tests, 22/22 agent tests and 2/2 kernel holdout tasks. The workflow
  recorded both display environment variables unset.
  [Workflow and evidence artifact](https://github.com/JackoPeru/Kreoda/actions/runs/48798985093)
- Windows, native source through `eb6d6f90`: OCCT self-test and 461/461 CTest
  cases. This includes the expired transaction regression and the closed 3MF
  and mirrored winding regressions. The tested core SHA-256 was
  `180E5378070D334FFCCD7DC061C4EC198EA1F953A565505D4CDE51C8314693ED`.
- With that Windows core, the kernel suite returned 50/50 and holdout 2/2.
  An independent parse of E44's 3MF found zero inconsistent directed edges
  using the stored indices, without welding. The signed volume was
  11779.751922 mm³ versus the analytic 11780.972451 mm³ (0.01036% error).
  An independent parse of E46's GLB found zero inconsistent directed edges
  after exact-position welding and a signed volume of 5999.999598 mm³.
- Windows hosted regression passed at `eb6d6f90`. The real Desktop section
  test verified zero triangles with opposed winding and 92 successful
  production picks through the blind-hole cap aperture.
  [Windows workflow](https://github.com/JackoPeru/Kreoda/actions/runs/48799494794)
- The native ICAD metadata change at `191a3b6` passed 462/462 CTest cases
  on Windows. The native wire probe verified preservation, explicit
  clearing, legacy omission and failed-save recovery on the same core build.
  [Ubuntu workflow for that commit](https://github.com/JackoPeru/Kreoda/actions/runs/48804147099)
- The revised X49 and X50 fixtures passed 2/2 holdouts at `46a9f5f`.
  The checks measured the 2 mm walls in both fixtures, four 3 mm bores in
  the enclosure, and two 12 mm bores and zero interference in the gearbox.
- The KML direct-call fixture and existing enclosure passed the GBNF
  validator from llama.cpp `ad4b0a30` at `25828ac`. The validator
  rejected an incomplete call; Kreoda compiled the valid fixture.
- The Windows agent suite passed 52/52 tests with the guidance at `94663f6`.
  The official MCP SDK listed five tools, whose compact JSON serialization
  measured 432 `o200k_base` tokens with tiktoken 0.12.0. The internal
  schema proxy measured 995.
- The headless workspace at `d1f3dde` reopened its editable KML state directly
  from ICAD, preserving the feature ID through a parameter edit. The
  migration probe also verified checkpoint recovery and byte-for-byte
  preservation of the live ICAD after a failed rebuild.
  [Ubuntu workflow](https://github.com/JackoPeru/Kreoda/actions/runs/48868163993)
- The real Windows Desktop, OCCT and official MCP SDK passed 4/4 hidden
  Electron cases at `c366dec`. An authenticated WebSocket peer saw one
  committed update for two staged changes. One Desktop Undo removed both.
  The peer never received the staged geometry or the failed assertion.
- The Windows headless bundle at `7f752aa` ran from a separate working
  directory with the bundled core. It evaluated a 10 × 20 × 30 mm box,
  asserted 6000 mm³, reopened the resulting ICAD and validated it.
  Ubuntu 24.04 CI also passed relocation, evaluation and validation without
  either display variable, then uploaded the Linux x64 package.
  [Workflow and artifact](https://github.com/JackoPeru/Kreoda/actions/runs/48871077937)
- Windows Agent finished 65/65 with the real core and a temporary directory
  reached through a junction at `5ad6c9b`. This covers the failure reproduced
  on hosted Windows where the temp root used a DOS short path.
- The comparative harness produced matching 100 × 50 × 20 mm, 100000 mm³
  STEP solids in both engines with a scripted provider. FreeCAD also
  distinguished contact, positive gap and volumetric overlap. Its shell
  section checks at `21b6a0a` accepted the exact and faceted open-shell
  fixtures and the X49 shell, and rejected a closed top and incorrect walls.
- At `3619153`, five scripted incremental tasks passed independent geometry
  checks from the initial and final STEP files on both engines. Kreoda
  preserved native feature identity in all five edits.
- At `592e5b3`, FreeCAD reopened the actual requested STL, 3MF and GLB
  artifacts on both engines. It found cylinders and planes in the tested
  Kreoda STEP, and only planes in the tested Forma STEP. Seven of the eight
  scripted export candidates met the requested format requirements.
- A repackaged Windows runtime with the MCP inspection response correction
  at `fa55d14` passed 65/65 Agent tests against real OCCT and the separate
  working-directory smoke. Its Bambu X1C/PLA check accepted the 2 mm shell
  and reported `PRINT_WALL_TOO_THIN` for the 0.25 mm shell.
  [Ubuntu workflow for that commit](https://github.com/JackoPeru/Kreoda/actions/runs/48873916727)

## Verified software gates

| # | Gate | Evidence | Verdict |
|---|---|---|---|
| 1 | KML lexer/parser/AST/compiler/runtime | 4/4 KML unit tests + 50/50 kernel tasks | PASS |
| 2 | Atomic transaction + rollback on failed assert | `kernel.test.ts` rollback test; revision/features unchanged | PASS |
| 3 | Incremental parameter edit preserves IDs/history | `kernel.test.ts`; hole 8→10, same feature id | PASS |
| 4 | Semantic persistent selectors | selector test (`faces.top`, plane, +Z); 50 tasks use vertical/top/hole selectors | PASS |
| 5 | B-Rep validation, measurement, interference | native CTest + `validateModel`; 50 kernel tasks | PASS |
| 6 | CPU PNG rendering (no GPU/Electron) | render test checks PNG signature; 4-view demo generated | PASS |
| 7 | SVG blueprint | `--blueprint` produced 82,526-byte SVG for the enclosure | PASS |
| 8 | Export verification STEP/STL/3MF/OBJ/glTF/GLB | kernel tasks E43–E46, independent parse/re-import and December 13 FreeCAD fixtures | PASS for tested fixtures |
| 9 | 3D print checks | enclosure demo: 0 errors/1 warning/2 info, mass estimate, visual map | PASS |
| 10 | MCP stdio with 5 tools | raw MCP test: initialize/list/spec/model/inspect/transaction | PASS |
| 11 | MCP schema budget | 432 `o200k_base` tokens from SDK listTools; 995 `kreoda-proxy-v1` tokens at `94663f6` | PASS |
| 12 | CLI headless | `kreoda eval/validate/print-check/render/export/bench` executed | PASS |
| 13 | Kernel benchmark ≥50 tasks | 50/50, holdout 2/2; report in `docs/benchmarks/` | PASS |
| 14 | Existing native regressions | CTest **458/458**, 35.04 s | PASS |
| 15 | Existing .NET clients | 479/479 (SessionClient 204, ModelingAgent 94, HermesBridge 148, Benchmark 33) | PASS |
| 15b | Existing Desktop unit tests | 688/688 across 103 files (Node localstorage file + `--no-file-parallelism`) | PASS |
| 15c | Protocol / command schema | 75/75 and 34/34 | PASS |
| 16 | Native visibility regression | 2/2 `FeatureVisibility.*`; hidden tool excluded from export | PASS |
| 16b | Native swept thread | 6/6 `Thread.*`: valid external/internal solids, parametric rebuild, crest advance, exact 60-degree external/internal profile-wire flanks | PASS |
| 17 | AI-layer tests | 22/22, including HTTP OpenAI-compatible provider + agent loop | PASS |

## Blocked / not verified

| # | Gate | Why blocked | Consequence |
|---|---|---|---|
| 18 | Live autonomous agent benchmark | Four Flash Next Autonomous pilot candidates passed independent geometry verification. The resumable 50-task run at `4f14a99` reached 298 of 300 candidates. On December 14 the continuation and the separate eight-task follow-up both received HTTP 429. | The last two gearbox candidates, the follow-up and full-suite rates remain open. [Partial results](kreoda-vs-forma.md) |
| 19 | Ubuntu Server headless run | Ubuntu 24.04 without display, real OCCT, agent tests, kernel holdouts and portable-package execution | PASS for the tested commits |
| 20 | External MCP clients | Codex, Claude Code and Hermes Agent each created and inspected a real OCCT solid through their own MCP client | PASS for local client interoperability. Hermes production gateway and voice were outside the client test. |
| 21 | Live Desktop/Quest co-editing with headless MCP | The real Quest client in Unity Editor authenticated to the Desktop relay and consumed native OCCT meshes at revisions 1–4 while Desktop and MCP edited the document. | Software co-edit passed. Co-edit on the headset remains open. |
| 22 | Real helical threads | Native swept helical B-Rep (`thread`) with ISO metric basic-profile geometry, ISO-derived flats and depths and a crest-advance section test; external/internal square-thread helpers; 60-degree flank regression test passes; tolerance classes/rounded roots not modeled | **PASS (basic profile)** |
| 23 | Full KML coverage of surface loft/sweep/offset/trim/extend | All native surface commands lowered in KML; dedicated end-to-end tests cover loft, sweep, offset, trim, extend, extrude/thicken and sew (open + solid modes) | PASS |
| 24 | Physical Desktop/Quest interaction | Hidden Desktop E2E passed. The full Quest EditMode suite passed 340/340 at the signed ARM64 APK commit `3695c51`. ADB listed zero headsets during the follow-up. | Physical headset acceptance is open. |
| 25 | Forma same-model head-to-head | Paired live pilot plus scripted acceptance of edits, export round trips, process RAM, checkpoint resume and real Bambu G-code. | Full matched suite remains open. [Pilot](benchmarks/paired-pilot-2026-12-12.json) |

## Follow-up — 2026-12-12

- Windows CI passed at `8a56924`, including native, JS and managed tests,
  packaged-core smoke tests and the full `test:all` regression.
  [Windows workflow](https://github.com/JackoPeru/Kreoda/actions/runs/48875663647)
- Ubuntu 24.04 headless CI passed at `592e5b3`, including package relocation,
  evaluation and validation without a graphical session.
  [Ubuntu workflow](https://github.com/JackoPeru/Kreoda/actions/runs/48875361396)
- Codex Desktop app-server 0.177.1 discovered all five MCP tools in an
  ephemeral Windows session, called `model` to commit a 10 × 20 × 30 mm
  OCCT solid, and read its persistent feature and volume of 6000 mm³
  through `inspect`. The client proof used direct tool calls.
- Claude Code 2.1.346 and the installed Hermes Agent also created and
  inspected the solid using isolated profiles and local scripted providers.
  Hermes discovered the tools through its default deferred tool search.
  The committed ICAD files were generated by the real Kreoda core.
- Flash Next Autonomous completed two matched P01 attempts per engine.
  FreeCAD verified all four geometries. A separate 50-task launch then
  returned continuous HTTP 429 before any agent CAD call. That run was
  stopped after recording the raw candidate outcomes.
- The integrated runner stopped on a scripted 429 after one request,
  respected its cooldown, and resumed with both real CAD engines. Both
  geometries passed and a subsequent resume issued zero requests. On
  Windows the run lock also released after the owning process terminated.
- In the integrated F41/F42 fixture, both real CAD engines produced valid
  solids and Bambu Studio generated eight G-code files with X1 Carbon/PLA
  settings. The F42 support claims matched the slicer observations. An
  independent FreeCAD follow-up measured 3 mm across 21 sections per engine
  on the archived scripted F41 open-shell examples. [Supplemental measurement](benchmarks/f41-scripted-open-shell-2026-12-12.json)
- Ubuntu CI passed at `4f14a99`, including the benchmark checkpoint and lock
  regression, the native and Agent test suites, and the relocated headless
  package. [Ubuntu workflow](https://github.com/JackoPeru/Kreoda/actions/runs/48990542106)
- The Quest Unity client at `dad2ad4` passed 340/340 EditMode tests with Unity
  `6000.3.25f1` and managed assemblies built from the same commit. These
  include 41 connection, 25 Home, 26 display, and 5 scene tests. The wire
  fixture used `ws` 8.23.1 and archived CAD mesh data.
- The Unity Android build at `3695c51` produced a 44,407,233-byte
  `com.kreoda.quest` APK with zero build errors. `apksigner` verified its v2
  signature. The ZIP payload contained the ARM64 Unity and IL2CPP libraries.
- In a hidden Desktop and Unity Editor run on December 12, the Quest client
  authenticated with the Desktop-issued one-use code and uploaded one mesh
  for the starting model. An MCP edit advanced the shared revision to 2.
  Two staged additions remained private until commit. At revision 3 the
  Quest client uploaded three meshes. A single Desktop Undo removed both
  additions at revision 4. A failed MCP assertion preserved that revision.
  The Playwright and Unity acceptance tests both exited zero.

## Interoperability follow-up — 2026-12-13

- FreeCAD 1.1.1 reopened a 60 × 40 × 20 mm Kreoda bracket as STEP, STL,
  3MF, OBJ, glTF and GLB. The mesh files each had 20 consistently wound
  triangles and formed one closed solid. Each solid matched the STEP
  geometry, with volume 40,800 mm³ and zero measured symmetric difference.
  The OBJ check applied Kreoda's Y-up millimetre convention. The glTF and
  GLB importer converted metres to millimetres. The 3MF declared millimetres.
- Kreoda CLI at `893d7ee` imported all six formats from a translated FreeCAD
  bracket measuring 54 × 38 × 17 mm and 29,529 mm³. Its six re-exported
  STEP solids all had zero measured symmetric difference from the FreeCAD
  original. These are fixture results. The E45 test above covers curved
  analytic STEP surfaces.
- Python's ZIP reader checked both ICAD entries and the manifest. A reopened
  ICAD accepted `set bracket.distance = 23`, retained its extrusion ID, and
  advanced from revision 1 to 2. FreeCAD measured 46,920 mm³ and zero
  symmetric difference from a 23 mm extrusion of the original profile.
- The Agent's JSON glTF verifier now reads the export's sibling `.bin` and
  measures its triangles before native re-import. The same bracket passed
  the CLI's STEP, OBJ, glTF and GLB checks. The Agent suite passed 70/70 with
  the real native core. The regression test also checks embedded data and
  rejects missing or empty buffers and an empty mesh.
- The reopened ICAD now also accepts a full-source incremental edit when
  the sketch definition matches. The 20 → 23 mm edit preserved both sketch
  and extrusion IDs. FreeCAD measured 46,920 mm³ and zero symmetric
  difference. A legacy set-only ICAD recovered the same extrusion ID for
  23 → 24 mm and kept one 48,960 mm³ solid. Changing points, plane or offset
  returned `KML_REBUILD_REQUIRED` and preserved the saved file byte-for-byte.
  The Agent suite passed 77/77 with the real native core.

The forward profile in millimetres is `(0,0)`, `(60,0)`, `(60,25)`,
`(36,25)`, `(36,40)`, `(0,40)`, extruded 20 mm at Z = 0. The independent
FreeCAD profile is `(2,3)`, `(56,3)`, `(56,26)`, `(35,26)`, `(35,41)`,
`(2,41)`, extruded 17 mm at Z = 5. The local measurement report SHA-256 is
`526cc0bf289e893eaf791babc4ca780c6b67bc9a9471b08e50a370c371eb3542`.
[Local measurement report](../../tmp/ai-first-audit-20261205/interop-obj-gltf-dec13/independent-freecad.json)

## Gear follow-up — 2026-12-14

FreeCAD 1.1.1 measured 24 tooth tips on each module-2 STEP gear. At 15° and
25°, the tip chords measured 1.750270 mm and 1.058536 mm. Both matched the
calculated chords. The default profile and explicit 20° profile coincided.
The 23-tooth fixture's 8 mm bore was concentric within 0.000001 mm, compared
with the previous 0.04194 mm offset. The updated Agent and kernel suites
passed 78/78 and 50/50, including both kernel holdouts. The profile uses
straight segments between the calculated stations.
[Local measurement report](../../tmp/mission-parent-check-dec13/gear-pressure-green/independent-freecad.json)

A relocated Windows headless bundle ran the 23-tooth fixture using its own
native core. It reopened the saved ICAD as a valid solid and verified the
1,560-triangle glTF and its sibling buffer.
[Local portable run](../../tmp/mission-parent-check-dec13/gear-portable-win/smoke/eval.json)

## Independent F41 wall verification — 2026-12-14

FreeCAD reconstructed both archived scripted 3 mm shells and measured each
wall and floor. The scorer passed thickness and the source minimum for both
engines. The rotated or translated orthogonal profile is supported when its
faces remain axis-aligned. The reflected, translated L fixture passed at
3 mm. The 2.75 mm shell met the 3 ± 0.3 mm tolerance and failed the separate
2.8 mm KML minimum. The attached thin rib left wall compliance unverified.
The live Forma export still failed the task's extents check.
[Standalone FreeCAD regression](../scripts/bench-f41-thickness-test.py)

## Verdict

- **GO** for the implemented headless AI layer: KML, transacted B-Rep modelling,
  semantic inspection, deterministic validation, CPU rendering, independent
  export verification, print checks, MCP, CLI and a 50-task kernel benchmark.
- **NO-GO for full mission acceptance**: gates 18, 21 and 24–25 (live agent, live
  collaboration, physical hardware, Forma head-to-head) are not satisfied. They are
  documented rather than fabricated.

The overall verdict is therefore **NO-GO** under the mission's own rule that any
unverified fundamental requirement prevents a complete GO.
