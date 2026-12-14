# Paired Kreoda and Forma CAD runner

`scripts/bench-compare-cad.mjs` runs original `BENCH_TASKS` through Kreoda and Forma, one clean session per candidate. It sends each task's original prompt with the same system prompt, configured model, temperature, turn limit, token limit, and provider timeout. Candidate order alternates by attempt. Each MCP server receives the same installed MCP SDK.

The runner defaults to all 50 originals, including holdouts X49 and X50. `--list` prints the compiled task IDs and categories without starting providers. Set `--only` to select a subset. Each attempt saves `config.json`, `trace.json`, and `result.json`. The suite saves `config.json`, `report.json`, and `resume.json`.

## Independent checks

After the agent turns finish, the harness creates a new empty export directory inside that candidate's session workdir and requests a fresh STEP there. The path stays inside each engine's registered workdir. Only that artifact is sent to FreeCAD. `FINAL`, tool output, and files written during the agent's own export calls are recorded but do not count as geometry proof.

FreeCAD reports extents, volume, validity, solid count, and shape-bearing objects imported from STEP. Supported task checks are bounding box, absolute or relative volume, validity, imported object count, interference volume and clearance. `bodyCountBasis` records how the imported objects were counted. The assembly checks require two or more solids and report the tolerance used for each pair.

Independent analytic overlap references cover selected primitives and plates. Defined bore fixtures use STEP cross sections and through probes. Defined open-shell fixtures use wall and floor sections. The runner audits supported validity, dimension, volume and bore assertions on single solids. Unsupported checks remain `unverified`.

Incremental tasks start from fixtures that FreeCAD verifies before editing. The runner verifies the final dimensions and checks Kreoda feature identity and dependencies around incremental commands. Native-format tasks reopen the agent-produced artifact in FreeCAD and compare it with the harness STEP. Optional Bambu Studio profiles enable real slicing and support observations for F41/F42. Physical printing is a separate check.

The M18 counterbore check measures equivalent diameters from STEP sections,
brackets the change in diameter and uses material probes to verify both
axial stages. Run `scripts/bench-m18-counterbore-test.py` with FreeCAD's Python
to verify the two entry sides and the wrong-depth, blind and separate-bore controls.
The M17 flange check finds the central bore and four bolt-hole centres in the
mid-height section, then checks diameters and full-height clearance. It measures
the bolt circle from the flange's section centroid, with no fixed angular
orientation. Run `scripts/bench-m17-flange-test.py` with FreeCAD's Python for
the translated and rotated flange and the wrong-circle, blind and wrong-diameter controls.

The M20 gear check counts radial peaks on the external contour at three
interior heights. It uses 0.1 mm sampling and three thresholds per section.
The tooth-count result feeds geometry scoring. Smooth rings fail the count
and constant-radius polygonal contours stay unmeasured. Module and flank shape
require separate checks. Run `scripts/test-bench-m20-tooth-count.py` with
FreeCAD's Python for the standalone controls.

The F41 check derives wall thicknesses from the planar boundaries of an
axis-aligned rectangular shell or L bracket. It confirms the reconstructed
shape with a FreeCAD boolean comparison before scoring the measured walls.
Other forms stay unmeasured with a reason. The task tolerance and the source
minimum are evaluated separately. Run `scripts/bench-f41-thickness-test.py`
with FreeCAD's Python to reproduce the controls.

## Aggregate metrics

The report measures geometry, agent completion (`FINAL` on the last line of a tool-free response), and full task requirements. One failed requirement proves nonconformance. Passing requires every check in the metric to be measured and satisfied. Provider or MCP errors are unmeasured. When the agent attempt is measurable and geometry metrics are absent, the exact empty-scene export error counts as a geometry and requirement failure. Pass@1, Pass@3, and final success use 1-based attempt ordinals and the any-pass/all-measured rule. Each metric records `passed`, `eligible`, `denominator`, and `totalTasks`. Pass@3 requires a configured budget of at least three attempts.

The suite config records the Kreoda revision and dirty status, engine and verifier hashes, and the MCP SDK version. Candidate records include the timing of provider responses and modelling calls, the available token counts, and sampled peak MCP process-tree RAM. Set `KREODA_BENCH_PYTHON` to a Python installation with `psutil` for the RAM sampler.

## Provider and timeout behavior

The 2026-12-05 pilot used the compiled Kreoda OpenAI-compatible provider. It makes one `fetch` per chat turn, aborts that request after 180 seconds by default, and has no retry loop; the agent loop exits with `provider_error` after a provider failure. The paired runner matches the 180-second default and no-retry behavior, recording `providerPolicy.retries: 0`; `--timeout-ms` sets the per-request deadline. The pilot report does not record whether `KREODA_LLM_TIMEOUT_MS` overrode that default. One edge differs: the pilot clears its abort timer after response headers, before JSON parsing; the paired runner keeps it active through JSON parsing. Runner HTTP errors omit response bodies, endpoint URLs, and credentials from saved traces.

MCP startup has a 30-second limit. MCP tool and tool-list requests use the same per-request timeout with SDK cancellation. FreeCAD verification has a 120-second limit. Child server and verifier processes are hidden on Windows.

HTTP 429 pauses the suite with exit code 75. `resume.json` records the affected candidate and any `Retry-After` header. Wait until its recorded retry time, then run with `--resume <run-directory>` in place of `--out`. Use the same checkout, runtime files, model and options. Resume keeps completed candidates and gives the interrupted attempt a fresh work directory.

## Run

Build `packages/agent` first. Build the Forma MCP executable from revision `5cecae80d791c63d0e9524996b51a3183d6f472c`. Supply that checkout with `--forma-source` to verify its revision. Provide the provider settings through the process environment. The report records the model name. Output is confined to the current checkout's `.codex/tmp` directory.

```powershell
$formaMcp = '<path to pinned Forma MCP executable>'
$formaSource = '<path to pinned Forma Git checkout>'
$sdkNodeModules = '<path to node_modules containing @modelcontextprotocol/sdk>'
$kreodaCore = '<path to compatible kreoda-core.exe>'
$env:KREODA_LLM_MODEL = '<same model for both engines>'
$env:KREODA_LLM_BASE_URL = '<OpenAI-compatible base URL>'
# Optional: $env:KREODA_LLM_API_KEY = '<key>'

node scripts/bench-compare-cad.mjs --help
$tasks = node scripts/bench-compare-cad.mjs --list | ConvertFrom-Json
$tasks.count

node scripts/bench-compare-cad.mjs `
  --forma-mcp $formaMcp `
  --sdk-node-modules $sdkNodeModules `
  --freecad-python 'C:\Program Files\FreeCAD 1.1\bin\python.exe' `
  --kreoda-cli 'packages\agent\bin\kreoda.mjs' `
  --kreoda-core $kreodaCore `
  --forma-source $formaSource `
  --attempts 3 --iterations 3 --max-tokens 1024 `
  --out '.codex\tmp\paired-cad'
```

Use `--only P01-box --attempts 1` for a single live pair. A full run with the options above records up to 300 candidates. To reproduce the print measurements, also supply `--slicer-exe`, `--slicer-machine`, `--slicer-process`, and `--slicer-filament` pointing to the same executable and profile files.

## Re-score a stored report

This command recomputes scores from stored verification and tool responses. It writes a new file, retaining the original report and checkpoint. Run it from the checkout root and replace both paths.

```powershell
node --input-type=module -e 'import { readFile, writeFile } from "node:fs/promises"; import { rescoreReport } from "./scripts/bench-compare-cad.mjs"; const report = JSON.parse(await readFile(process.argv[1], "utf8")); await writeFile(process.argv[2], JSON.stringify(rescoreReport(report), null, 2) + "\n", { flag: "wx" });' '.codex\tmp\raw-report.json' '.codex\tmp\rescored-report.json'
```

## Verify an existing pilot artifact without a model call

```powershell
$freecad = 'C:\Program Files\FreeCAD 1.1\bin\python.exe'
$step = '..\tmp\ai-first-audit-20261205\same-model-p01-aLCqRd\kreoda\part.step'
& $freecad scripts/bench-compare-step.py $step `
  --task-id P01-box `
  --checks-json '[{"kind":"bbox","value":[100,50,20],"tol":0.5},{"kind":"volume","value":100000,"tol":1}]' `
  --assertions-json '{"source":["valid(b)","width(b) == 100","depth(b) == 50","height(b) == 20","volume(b) == 100000"],"edit":[]}'
```

## Limits

The December 5 pilot measured a single P01 pair. Both STEP geometries passed and Forma emitted `FINAL`. Later pilot and partial-suite evidence is recorded in the comparison. [December 5 pilot](paired-pilot-2026-12-05.json), [comparison](../kreoda-vs-forma.md), [benchmark overview](README.md).
