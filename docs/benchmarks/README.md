# Kreoda benchmark suite

## Layout

- `packages/agent/src/bench/tasks.ts` — 50 original tasks, 10 categories,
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
| Total task time | 23.6 s |
| Median task | 0.225 s |

All 50 passed in this run. The suite was iterated during development (initial
7/50 exposed real KML/geometry bugs: units mapping, tool-body visibility,
incremental label refresh, gear bore, profile validity). Final result is the
`kernel-2026-12-04` artifact; no task was weakened or skipped to obtain it.

## Agent harness

`kreoda bench agent` implements Pass@k, token/tool/time accounting and a
deterministic compliance matrix. It was **not run live** because this host has no
LLM endpoint or credentials. With no provider it writes an explicit BLOCKED
report and never fabricates a pass rate. This blocked artifact is saved in
`docs/benchmarks/agent-blocked-2026-12-04/` (one task selected; the harness
prints BLOCKED for any task). See `docs/phase-17-acceptance-gates.md`.

## Forma comparison

Same-model, same-prompt, same-budget head-to-head was **not run** (requires a
Forma build and model credentials). Do not compare Kreoda's 50/50 kernel result
to Forma's 12-model mesh-model agent benchmark; they measure different layers.
See `docs/kreoda-vs-forma.md`.

