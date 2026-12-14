# Kreoda vs Forma — audited capability matrix (2026-12-05)

## Scope and source pin

Forma source was reviewed at commit
5cecae80d791c63d0e9524996b51a3183d6f472c. The public v0.4.5 tag resolves to
afa9ca56b33616542f741b6ebda256ad27cc92d1, so release-tag claims are not treated
as source at the audit commit.

Primary Forma sources: [PolyMesh](https://github.com/wrong-nebula/forma/blob/5cecae80d791c63d0e9524996b51a3183d6f472c/crates/forma-core/src/mesh.rs),
[DSL and evaluator](https://github.com/wrong-nebula/forma/blob/5cecae80d791c63d0e9524996b51a3183d6f472c/crates/forma-lang/src/lib.rs),
[CLI/MCP](https://github.com/wrong-nebula/forma/blob/5cecae80d791c63d0e9524996b51a3183d6f472c/crates/forma-mcp/src/main.rs),
[STEP export](https://github.com/wrong-nebula/forma/blob/5cecae80d791c63d0e9524996b51a3183d6f472c/crates/forma-core/src/export.rs),
[importers](https://github.com/wrong-nebula/forma/blob/5cecae80d791c63d0e9524996b51a3183d6f472c/crates/forma-core/src/import.rs),
[forma-print](https://github.com/wrong-nebula/forma/tree/5cecae80d791c63d0e9524996b51a3183d6f472c/crates/forma-print),
[benchmark README](https://github.com/wrong-nebula/forma/blob/5cecae80d791c63d0e9524996b51a3183d6f472c/bench/README.md),
[mesh verifier](https://github.com/wrong-nebula/forma/blob/5cecae80d791c63d0e9524996b51a3183d6f472c/bench/verify.py),
[benchmark gate](https://github.com/wrong-nebula/forma/blob/5cecae80d791c63d0e9524996b51a3183d6f472c/bench/gate_verify.py),
[published extended report](https://github.com/wrong-nebula/forma/blob/5cecae80d791c63d0e9524996b51a3183d6f472c/docs/EXTENDED_BENCHMARK_REPORT.md).
Forma manifests declare GPL-3.0-or-later. Kreoda remains an independent
architecture. No Forma source, parser, grammar or implementation is copied or
derived here.

Evidence labels distinguish source inspection, repository-published results
and measurements reproduced in this Windows audit.

## Capability matrix

| Area | Kreoda | Forma at pinned commit |
|---|---|---|
| Canonical geometry | OCCT 8.0.1 B-Rep with OCAF/TNaming and feature DAG. | PolyMesh vertex/face representation with Forma-Pipe evaluation over mesh scenes. STEP export is also mesh based. |
| Modeling and history | KML lowers to Kreoda typed commands. Native feature history and semantic IDs remain canonical. | Forma-Pipe and Forma-DSL evaluate mesh operations. MCP eval uses scene transaction snapshots. |
| STEP | Independent FreeCAD reopen of E45 verified one solid and five analytic cylindrical faces for that fixture. This is fixture evidence, not a blanket claim for every shape. | STEP export is implemented. write_step_bytes emits faceted AP214 planar faces from PolyMesh, with no analytic cylindrical or NURBS surfaces. |
| Other interchange | ICAD, STEP, STL, 3MF, OBJ and glTF/GLB paths exist. | GLB, OBJ and STL import. GLB, STEP, 3MF, STL, OBJ, SVG and PNG export are exposed. |
| Language and CLI | Original KML 1 with lexer, parser, validation and typed lowering. Headless kreoda CLI. | forma-lang provides Forma-Pipe and Forma-DSL. The Rust CLI supports eval, inspect, render and draw. |
| MCP | Five official tools: model, inspect, transaction, export and spec. | Four core tools: eval, inspect, tx and export. Advanced language topics load through inspect on demand. |
| Schema token evidence | 432 `o200k_base` tokens and 1,713 UTF-8 bytes for the serialized five-tool array at `4a53d1e`. | 1,005 tokens and 3,104 bytes for the four-tool array, using the same SDK, serialization and tokenizer. |
| 3D printing | Kreoda print checks and export paths are part of the headless package. | forma-print is an implemented opt-in addon. It has nine mesh DFM checks, orientation scoring, per-face heatmaps, profiles, 3MF export, CLI, optional stdio MCP tools and dedicated tests. Its DFM and orientation results are mesh-based diagnostics, not physical print guarantees. |
| Rendering | CPU PNG/SVG paths are available in the headless layer. | CPU PNG/SVG rendering is present in the Forma sources. |
| Desktop/Quest collaboration | The authenticated Desktop relay passed real shared-document MCP co-edit, staged isolation, and grouped Undo. Physical Quest acceptance is open. | The audited Forma MCP is a standalone mesh scene. No Kreoda-compatible shared session adapter was verified. |
| License | Kreoda architecture and source remain independent. | Workspace and addon manifests identify GPL-3.0-or-later. |

## Benchmark evidence

Forma's repository publishes benchmark definitions, archived logs and reports.
bench/README describes a 12-geometry verification gate. verify.py performs
independent mesh checks. gate_verify.py runs Forma's own geometry, MCP, token,
footprint and latency gates. The published extended report describes Forma
versus Blender trials, not Forma versus Kreoda. These results are vendor
published and were not reproduced or compared in this audit.

Kreoda's kernel task suite and the independent file checks below were reproduced
on the stated Windows baseline. Their timings are not compared with Forma
results because hardware, geometry, runtime, prompts and budgets were not
matched. No performance winner is claimed.

## Kreoda Windows evidence

Baseline source is cf4bb4bd770a032b6730d3f7de68b4872ec3b497 with Desktop commit
194a0c1826f7401fd1c16268c80c11a6b044f8cb integrated at checkout commit
05d8c015d5a26e8537be38cf5d3cd2566d9883ac. The rebuilt OCCT core binary was
hashed at 9ECBE480AB9ECAA44BA5CA86838FE89C339EE512BB565285FD94443244A84745.
The build source worktree was at the exact cf4bb4b baseline.

- Native CTest: 458/458 passed. Evidence:
  [CTest log](../../tmp/ai-first-audit-20261205/ctest-baseline.log).
- Agent suite: 22/22 passed against the fresh core. Evidence:
  [fresh-core log](../../tmp/ai-first-audit-20261205/agent-test-baseline-fresh-core.log).
  The earlier explicit-file run against the older core was 21/22 because the
  thread command returned UNKNOWN_COMMAND. The directory alias invocation
  failed with MODULE_NOT_FOUND. Neither earlier run is presented as a passing
  result.
- Kernel suite: 50/50, holdout 2/2, started 2026-12-05. Evidence:
  [results](../../tmp/ai-first-audit-20261205/kernel-baseline/results.md).
- FreeCAD 1.1.1 reopened E45 STEP: one solid, 50 × 30 × 20 mm, five analytic
  cylindrical faces, volume 28840.177028497506 mm³ versus analytic
  28840.17702849743 mm³. E43 STL reopened as a closed solid, 40 × 30 × 20 mm,
  volume 23607.359375 mm³ versus analytic 23607.300918301276 mm³.
  [FreeCAD result](../../tmp/ai-first-audit-20261205/freecad-reference-check.json).
- Official @modelcontextprotocol/sdk 1.32.2 called listTools, model and inspect
  against real OCCT. Five tools were listed. Inspect returned volume
  23607.300918301273 mm³ at revision 1.
  [SDK result](../../tmp/ai-first-audit-20261205/mcp-sdk-baseline.json).
- Token measurement used tiktoken 0.12.0, o200k_base, over compact
  JSON.stringify(tools) from SDK listTools: 417 tokens and 1,680 bytes.
  [measurement](../../tmp/ai-first-audit-20261205/mcp-tools-token-count.json).

## Open gates and judgment

The initial audit reproduced a mixed transaction failure and found that the
ICAD file and its editable sidecar saved independently. The follow-up verified
owned MCP transactions at `b690574`, atomic ICAD state and recovery at
`d1f3dde`, and the Desktop relay with actual OCCT at `c366dec`.

## Matched pilot

Both engines ran on the same Windows host. FreeCAD independently verified the
STEP geometry produced by Flash Next for the same P01 prompt, system message,
temperature and three-iteration budget. Both produced a valid 100 × 50 × 20 mm
solid. Forma emitted FINAL after one tool call and used 3,085 tokens. Kreoda
ran three tool calls, used 3,280 tokens and exhausted the iteration budget
before FINAL. This is one trial per engine.

A separate cylinder kernel fixture shows analytic STEP volume on Kreoda.
Forma's planar approximation had a 0.641% volume error at 32 segments and
0.040% at the observed limit of 128 segments. The initial MCP tool arrays
measured 417 tokens for Kreoda and 1,005 for Forma with the same o200k_base
serialization. This measures schema size independently from model token use.
[Paired traces and independent measurements](benchmarks/paired-pilot-2026-12-05.json)

Ubuntu 24.04 passed the no-display OCCT build, CTest, agent tests and kernel
holdout at commit `5f294e15`. The follow-up corrected both the build
prerequisites and binary file opening on POSIX.
[Ubuntu run and evidence](https://github.com/JackoPeru/Kreoda/actions/runs/48798985093)

The Dec 11 comparative runner independently verified the scripted P01
fixture on both engines. In its latest live retry, the same Flash Next
endpoint returned HTTP 429 to both engines before their first tool call.
Those candidates remain unmeasured. FreeCAD now measures assembly gap and
interference, and sampled wall and floor dimensions for specified open shells.
Independent analytic references report volumetric IoU and symmetric-difference
volume for eight primitive and plate fixtures after centre alignment. Four
plate fixtures also use three STEP cross-sections and full-height probes at
the requested bore centres. The reported diameters come from section areas.
The runner starts both sessions in millimetres and records Forma's unit
setup separately from the model's calls. The traces time each MCP call and
provider response. A scripted invalid-box fixture on each engine recorded
one rejected tool call, a corrected invocation, valid independent geometry
and FINAL.
The benchmark now measures sampled peak resident memory during modelling.
The scripted P01 recovery test observed both real MCP process trees,
including the Kreoda native child. The report records the sample count and
the measurement window for each candidate.
An HTTP 429 pauses the run and retains its checkpoint, including the
provider's requested retry time. Resume keeps completed candidates and
starts each interrupted execution in a fresh directory.
The five incremental tasks now begin from independently checked starting
parts. A scripted run verified all ten initial and final geometries across
the two engines. Kreoda preserved the five sets of native feature IDs and
dependencies through incremental edits. Forma's exported geometry passed
the same dimensional checks; parametric identity remains unmeasured.
The width correction checks the holes against the starting datum so a
change in the part's bounding-box centre cannot hide moved holes.
The four format tasks reopen the agent's requested artifact in FreeCAD and
compare it with the final scene's independently imported STEP. Both engines
passed the scripted STL, 3MF and GLB round trips. Kreoda passed the analytic
STEP case. Forma's tested STEP contained only planar faces and failed that
case's cylindrical-surface requirement.
The F41/F42 fixtures on both engines produced G-code with Bambu Studio.
The paired run records print-time and filament annotations, support-on/off
observations and a separate F42 agent claim. A supplemental FreeCAD check
measured 3 mm at all 21 sampled sections in each scripted F41 open shell.
Physical printing remains open. [F41 measurement](benchmarks/f41-scripted-open-shell-2026-12-12.json)

On December 12 the live Flash Next Autonomous pilot passed geometry and
emitted FINAL for both engines across two attempts in alternating order.
Kreoda used one modelling call and two inspection calls per attempt,
consuming 4,154 and 4,197 tokens. Forma used one call per attempt, consuming
3,363 and 3,377 tokens. The 50-task launch received HTTP 429 before its first
agent CAD call and was stopped. [December 12 pilot](benchmarks/paired-pilot-2026-12-12.json)

In the resumed 50-task run, the checkpoint at 16:22 UTC contained 49 of 300
candidates. FreeCAD confirmed geometry for 15 of 25 finished Kreoda candidates
and 9 of 24 Forma candidates. The `FINAL` counts were 2 and 10 respectively.
These are separate partial counts, primarily from the first eight primitive
tasks. The provider paused the run before the first Forma enclosure candidate.

The December 12 checkpoint at 21:01 UTC contained 132 of 300 candidates, six
per task for the first 22 tasks. The archived export responses confirmed 37
empty Kreoda scenes and 5 empty Forma scenes. The revised scorer counts those
as geometry and requirements failures. Provider failures and missing oracle
measurements remain unmeasured. The correction ran offline against a copy of
the raw report and issued no model requests.

| Partial result | Kreoda | Forma |
| --- | ---: | ---: |
| Geometry Pass@1 | 9/21 | 7/18 |
| Geometry Pass@3 | 11/20 | 9/16 |
| Agent FINAL Pass@1 | 0/22 | 1/22 |
| Agent FINAL Pass@3 | 1/22 | 10/21 |

Each denominator counts eligible tasks for that metric and attempt window.
The source report SHA-256 is
`BED1E3BA56CA54986E56393A69F1C0D26303B6FB03F26C51C6C11B61CE8F0F00`.
The separately rescored JSON SHA-256 is
`3CC4A9D4D71A1D1553B586FAFFED3015CA9A6506BE86ACCCE093FD1F16ABEC03`.

The next checkpoint retained 203 of 300 candidates, 102 from Kreoda and 101
from Forma. The December 13 resume reached HTTP 429 again on candidate 204.
The offline score counted 61 empty Kreoda scenes and 11 empty Forma scenes.
The source report SHA-256 is
`f8d6a0f0c7636c68697e2599a665ab55b55f901dfaadb0c5931f8dbda275b403`.
The derived report SHA-256 is
`f3064c0fa6cbfe574250f9d61a090e36b014e3fd35610c07be4a3162454daccc`.

At 12:01 UTC on December 13, the run paused at 298 of 300 candidates.
The final two candidates are the third attempts for the gearbox holdout.
These comparisons use tasks eligible for the metric on both engines at
that checkpoint.

| Partial result on jointly eligible tasks | Kreoda | Forma |
| --- | ---: | ---: |
| Geometry Pass@1 | 11/44 | 15/44 |
| Geometry Pass@3 | 16/40 | 19/40 |
| Agent FINAL Pass@1 | 0/50 | 2/50 |
| Agent FINAL Pass@3 | 1/45 | 12/45 |
| Full requirements Pass@1 | 9/41 | 9/41 |
| Full requirements Pass@3 | 13/37 | 13/37 |

The source report SHA-256 is
`75d62c740743ee9d04fe370cc4ea27a00ffc6ed9de9f5a9e78ebe9bf9ef9e234`.
The derived report SHA-256 is
`0b6d3a3995e36fcfd288ecaeb9255cbbdd808de526000d8421c6326ef87ecfc5`.

On December 14 at 08:10, 08:40 and 13:52 UTC, restarts from the saved checkpoint
received HTTP 429 for the next gearbox candidate. The original run stayed at
298/300. The server's model catalog responded at 08:29 UTC and listed the
configured model.
The prespecified eight-task follow-up started separately at 08:23 UTC with
CAD source `893d7ee`, runner argument fix `593a531`, the same model, three
turns, temperature zero and 1,024 tokens per turn. Its first request, for
P02-cylinder, also received HTTP 429 before any CAD tool call. The continuation
at 08:54 UTC received the same response. All 16 follow-up candidates remain
pending. The checkpoint accepts a resume with the same
runner and runtime inputs.
Follow-up report SHA-256 `b942eddf9216cb57965ffe6d6cbeb03e5b1978b08d5b2e60b2e71d0aff827444`.

In E43, FreeCAD reopened all six requested STL files. In E45, Kreoda
produced valid geometry in all three attempts but did not call a successful
requested STEP export. Forma exported two requested STEP files. Each had
planar faces only, so neither met the analytic-cylinder requirement. The
third Forma attempt produced no requested STEP file.

At the 264-candidate checkpoint, nine Kreoda candidates had passed independent
geometry checks and completed a successful modelling call before the last
turn, yet ended without `FINAL`. Six of those used `inspect` on the last turn.
Forma had 22 such candidates, one of which used `inspect` on the last turn.
The trace audit identifies a case for testing the shorter MCP guidance and
the new feature-label and assertion feedback against the same turn budget.

A separate audit of the 144 Kreoda candidates outside the holdouts found
211 unknown `spec` requests in 128 candidates. Of those candidates, 120
called `spec` again on a later turn and zero emitted `FINAL`. Replaying the
stored topic strings against the current catalog resolves 115 of the 211
requests. Of these, 71 map to the latest KML aliases and the new operation
and parametric-edit guidance. The example snippets passed against real OCCT,
including an 8 → 10 mm hole edit on one feature ID. The MCP schemas remain
at 999 proxy tokens. This replay measures documentation coverage.
Trace audit SHA-256 `DEBFF1BD4400DF3E82A05238C2E2F24D0638FEE718766A973A6E1EE4163DF88F`.
Catalog replay SHA-256 `CD0024CDE06A087DC5DCD73B5FF4B55A17859BA17336CACCF87898B431467CB4`.

A separate replay restored compilation for seven archived programs from four
non-holdout tasks by enabling the documented `parallel_to` selectors. Real
OCCT verified the positive box, cylinder and fillet controls. The seven
archived programs still encountered runtime errors, including four instance
failures, on fresh copies. Agent and geometry success rates for the stored
benchmark remain based on its pinned runtime.
Compiler replay SHA-256 `524fc421c009e0314f5d486baca5966d6c5b3d81e1abceb0f9f4c6c4a4d8fbb4`.
Native replay SHA-256 `b0dd6b4a3865fabbbf37e0924cfa7025e16d69c1eb03a614457f43508e6aba6b`.

Bambu Studio generated six verified nonempty G-code files in the live run.
It sliced the Forma F41 artifact and one independently verified F42 solid per
engine, with supports enabled and disabled. The Forma F41 artifact failed
the benchmark's X/Y/Z extents check. The selected
F42 attempts did not emit a support claim. The measurement record SHA-256 is
`BF7DF1D91FD97358A75E8A850081177A085191CDC08B5C1D36AF5736432347F0`.

Among the first 75 matched attempts, both engines passed independent geometry
checks in 14 pairs. These medians describe that subset.

| Metric | Kreoda | Forma |
| --- | ---: | ---: |
| Agent elapsed time (s) | 11.07 | 15.56 |
| Time in modelling MCP calls (ms) | 153.86 | 0.90 |
| MCP calls per candidate | 4 | 2.5 |
| Input tokens | 4,820 | 5,030 |
| Output tokens | 511.5 | 813.5 |
| Reasoning tokens | 262.5 | 612.5 |
| Total tokens | 5,312.5 | 5,720.5 |
| Sampled peak MCP process-tree RAM (MiB) | 96.0 | 12.6 |

RAM sampling covers modelling calls. The selection identifies attempts by
task and attempt index. The analysis JSON SHA-256 is
`42B5246E180C4636D7A7CC7AC5F6B83061DC2F79806A241891143885DDAF4D96`.

A supplemental FreeCAD pass measured the M16 bushing bores in the five STEP
artifacts emitted after resuming. Three cross sections per artifact gave
equivalent diameters of 12.000 mm for both Kreoda exports and 11.996 mm,
11.961 mm and 11.961 mm for Forma. The first Forma artifact and both Kreoda
artifacts met the task's ±0.01 mm bore tolerance under this section method.
All five cleared the same 11.8 mm through probe. The archived run retains
its original geometry scoring.

The FreeCAD verifier now runs this bore check for M16 and for the 8 mm bore
in M20. The three archived Forma M20 STEP solids each measured an equivalent
bore diameter of 15.949 mm across the three sections and failed the check.
The three Kreoda M20 attempts produced no STEP artifact. A supplemental
mid-height trace sampled the three byte-identical Forma STEP outlines every
0.1 mm. Each showed 24 radial rises at three thresholds, with measured radii
from 21.493 to 26.000 mm. Pitch geometry and tooth profile remain open.
The supplemental trace SHA-256 is
`44f377f5b019881f5cc1387c283d8ba4ac46abaa7168c037669a5f24d2a472a2`.
The verifier now includes a tooth-count check for M20 in the geometry score.
FreeCAD counted 24 radial peaks across three sections in a Kreoda reference,
its rotated and translated copy, and the archived Forma STEP. The 23-tooth
control and smooth ring failed. Two constant-radius polygons stayed unmeasured
even though their 24 sides could produce 24 crossings. The archived Forma
STEP still failed the independent bore check. The module and tooth-flank
geometry require separate measurements.
Score verification SHA-256 `23cd8184816a650a92c91e8e6409b8f1fac4c1f124dcde03841373b4899f04e1`.
The earlier bore measurement report
SHA-256 is `943172B6603C6D57DE21EBBDDA2913089FF7D854E446D2A16C363CF7B5B0EE39`.
Replaying the eight stored STEP exports with the updated verifier produced a
separate version of the 203-candidate report. Geometry Pass@3 was 14/32 for
Kreoda and 13/29 for Forma using each engine's eligible tasks. The derived
report SHA-256 is `e6373e19305966ca35901ec25f51b16aa2f4e82dab8b1681af05c089098a272e`.

For M18, the FreeCAD verifier now checks the 5 mm through bore and the 10 mm
counterbore as two axial stages. It checks equivalent section diameters,
concentricity, depth and material overlap on either entry side. A separate
replay of the three archived Forma STEP files failed attempts 1 and 2 and
passed attempt 3, with a depth bracket of 5.991–6.001 mm. Kreoda produced no
STEP file in those M18 attempts. The derived 298-candidate report SHA-256 is
`6b85e47e9b9ee04c5a77ec2759f17f6506c61fdc07f9cc5d1a01e06ae5ff1804`.

For M17, FreeCAD measured two archived Forma STEP files against the requested
central bore and bolt circle. Attempt 1 contained only the central opening at
mid-height and failed. Attempt 2 contained one 30 mm central bore and four 6 mm
through bores at 35 mm radius, within the 0.1 mm tolerance. The separate replay
also evaluated the corresponding source assertion. The original run preserves
the verifier and measurements that were pinned at launch.

A separate rescore of the 298-candidate snapshot uses the M17 and M18
measurements. Among tasks measurable on both engines, geometry Pass@3 was
16/42 for Kreoda and 21/42 for Forma. Full-requirement Pass@3 was 13/39 and
15/39. The derived report SHA-256 is
`82835aed8123e863b91216e1a393f4c2be7746cec2b935ff8073d6013bb3fe82`.
The December 13 Kreoda kernel suite passed 50/50, including both holdouts.
FreeCAD verified the kernel suite's own M17 model against the same flange
checks in a separate deterministic replay.

A separate December 12 schema measurement used MCP SDK 1.32.2 and
`tiktoken` 0.12.0. Kreoda's serialized tool array used 432 tokens and Forma's
used 1,005, a 57.0% reduction in schema tokens. The live pilot counts above
include each agent's actual modelling and inspection exchanges.
[Matched schema measurement](benchmarks/paired-schema-2026-12-12.json)

Overall mission status remains **NO-GO**. Full-suite matched comparisons and
physical Quest acceptance remain open.
[Acceptance gates](phase-17-acceptance-gates.md)
