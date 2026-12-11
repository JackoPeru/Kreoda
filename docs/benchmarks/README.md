# Kreoda benchmark suite

## Layout

- `packages/agent/src/bench/tasks.ts` — 50 original tasks, 11 categories,
  4 difficulty labels, 2 holdout tasks (`X49`, `X50`) never used to tune the
  implementation.
- `packages/agent/src/bench/run.ts` — kernel runner and live-agent harness.
- `docs/benchmarks/kernel-2026-12-04/` — raw result for this run:
  `report.json`, `results.md`, per-task project/artifact directories.
- `docs/benchmarks/kernel-2026-12-04.log` — console output.

## What is measured

Kernel suite (no LLM):

- KML compile/execution and native transaction commit;
- mandatory asserts;
- analytic/structural expectations declared in the task file (bbox, volume,
  hole count/diameter, thickness, bodies/solids, clearance, interference);
- B-Rep validity and derived-mesh manifoldness;
- mesh-vs-B-Rep volume consistency (≤2%);
- export parse + fresh-kernel re-import for STEP/STL/3MF/GLB;
- print checks where the task requests them;
- incremental edits: commit, parameter identity, expected new value;
- wall-clock time per task.

The engine is **not the only oracle**: expected volumes/dimensions are computed
analytically in the task file; export files are parsed by an independent
TypeScript parser and re-imported by a second kernel process. Seal quality is
still ultimately an OCCT measurement; the benchmark reports that basis.

## Reproduce

```bash
node node_modules/typescript/bin/tsc -p packages/agent/tsconfig.json
node packages/agent/bin/kreoda.mjs bench list
node packages/agent/bin/kreoda.mjs bench kernel --out bench-results/kernel-$(date +%Y%m%d)
node packages/agent/bin/kreoda.mjs bench kernel --holdout-only --json
```

Select one task/category:

```bash
node packages/agent/bin/kreoda.mjs bench kernel --category mechanical --json
node packages/agent/bin/kreoda.mjs bench kernel --only P07-fillet --json
```

## Result — 2026-12-04

Windows 11 x64 · OCCT 8.0.1 · Node 26.12.1 · Release core.

| Metric | Value |
|---|---:|
| Tasks | 50 |
| Passed | **50** |
| Pass rate | **100.0%** |
| Holdout | **2/2** |
| Total task time | 20.5 s |
| Median task | 0.238 s |

All 50 passed in this run. The suite was iterated during development (initial
7/50 exposed real KML/geometry bugs: units mapping, tool-body visibility,
incremental label refresh, gear bore, profile validity). Final result is the
`kernel-2026-12-04` artifact; no task was weakened or skipped to obtain it.

## Agent harness

`kreoda bench agent` checks each attempt against the task's declared expectations
using measurements from the produced workspace, then records B-Rep and derived
mesh validation. Every attempt keeps its prompt, expected checks, provider/model
identity, budget, phases, measurements and available token/tool use. Reports do
not include provider headers or credentials.

- Pass@1 scores ordinal 1 only. An incomplete first attempt leaves that task
  unmeasured; the report shows the eligible denominator.
- Pass@3 scores a task when any evaluated attempt with ordinal 1–3 passes. With
  no success in that window, it scores failure only when all three attempts
  were evaluated and failed. Otherwise the task is unmeasured. Later success
  does not change Pass@3.
- `--attempts` and `--max-iterations` accept positive integers (defaults
  1 and 8). Use at least three attempts to measure Pass@3. Final success
  counts any independently verified success within the configured budget. A
  failure is measured only when every configured attempt was evaluated; an
  infrastructure failure leaves the task out of that denominator. The CLI
  exits successfully only when the full selected task population is measured
  and every task passes.
- No provider or `ScriptedProvider` means Pass@1, Pass@3 and final-success
  rates are unmeasured, not zero-percent agent performance.
- Export tasks require an agent-produced artifact and a fresh independent
  verification. Incremental tasks start from `task.source` and require both an
  incremental model call and preserved target feature identity. Missing proof
  is reported as unverified and fails that gate.

`ScriptedProvider` validates the harness against the real kernel; it is not an
agentic measurement. See `docs/phase-17-acceptance-gates.md`.

## Forma comparison

A paired Flash Next pilot used the same P01 prompt and budgets for Kreoda and
Forma. Results include both per-turn traces, FreeCAD geometry checks and a
separate cylinder kernel comparison. The full matched suite remains open.
[Paired pilot](paired-pilot-2026-12-05.json) · [Capability matrix](../kreoda-vs-forma.md)
