# Paired Kreoda and Forma CAD runner

`scripts/bench-compare-cad.mjs` runs original `BENCH_TASKS` through Kreoda and Forma, one clean session per candidate. It sends each task's original prompt with the same system prompt, configured model, temperature, turn limit, token limit, and provider timeout. Candidate order alternates by attempt. Each MCP server receives the same installed MCP SDK.

The runner defaults to all 50 originals, including holdouts X49 and X50. `--list` prints the compiled task IDs and categories without starting providers. Set `--only` to select a subset. Each attempt saves `config.json`, `trace.json`, and `result.json`; the suite saves `config.json` and `report.json`.

## Independent checks

After the agent turns finish, the harness creates a new empty export directory inside that candidate's session workdir and requests a fresh STEP there. The path stays inside each engine's registered workdir. Only that artifact is sent to FreeCAD. `FINAL`, tool output, and files written during the agent's own export calls are recorded but do not count as geometry proof.

FreeCAD reports extents, volume, validity, solid count, and shape-bearing objects imported from STEP. Supported task checks are bounding box, absolute or relative volume, validity, imported object count, interference volume and clearance. `bodyCountBasis` records how the imported objects were counted. The assembly checks require two or more solids and report the tolerance used for each pair.

Hole count and diameter, wall thickness, and export-round-trip checks remain `unverified`. The runner audits direct validity, dimension, and volume assertions when the STEP contains one solid. Other assertions stay `unverified`. For incremental tasks, the starting fixture has yet to be seeded and pre-edit assertions stay `unverified`. Only `edit.expect` checks are compared with the exported result. Native-format round trips and printability remain `unverified`.

## Aggregate metrics

The report measures geometry, agent completion (`FINAL` on the last line of a tool-free response), and full task requirements. One failed requirement proves nonconformance. Passing requires every listed condition to be independently measured and satisfied. Provider or MCP errors are unmeasured. Pass@1, Pass@3, and final success use 1-based attempt ordinals and the any-pass/all-measured rule. Each metric records `passed`, `eligible`, `denominator`, and `totalTasks`. Pass@3 requires a configured budget of at least three attempts.

The suite config records the Kreoda checkout commit and whether its working tree was dirty alongside binary hashes.

## Provider and timeout behavior

The 2026-12-05 pilot used the compiled Kreoda OpenAI-compatible provider. It makes one `fetch` per chat turn, aborts that request after 180 seconds by default, and has no retry loop; the agent loop exits with `provider_error` after a provider failure. The paired runner matches the 180-second default and no-retry behavior, recording `providerPolicy.retries: 0`; `--timeout-ms` sets the per-request deadline. The pilot report does not record whether `KREODA_LLM_TIMEOUT_MS` overrode that default. One edge differs: the pilot clears its abort timer after response headers, before JSON parsing; the paired runner keeps it active through JSON parsing. Runner HTTP errors omit response bodies, endpoint URLs, and credentials from saved traces.

MCP startup has a 30-second limit. MCP tool and tool-list requests use the same per-request timeout with SDK cancellation. FreeCAD verification has a 120-second limit. Child server and verifier processes are hidden on Windows.

## Run

Build `packages/agent` first. Provide the provider settings through the process environment. The report records the model name. Output is confined to the current checkout's `.codex/tmp` directory.

```powershell
$audit = (Resolve-Path '..\tmp\ai-first-audit-20261205').Path
$kreodaCore = '<path to compatible kreoda-core.exe>'
$env:KREODA_LLM_MODEL = '<same model for both engines>'
$env:KREODA_LLM_BASE_URL = '<OpenAI-compatible base URL>'
# Optional: $env:KREODA_LLM_API_KEY = '<key>'

node scripts/bench-compare-cad.mjs --help
$tasks = node scripts/bench-compare-cad.mjs --list | ConvertFrom-Json
$tasks.count

node scripts/bench-compare-cad.mjs `
  --forma-mcp "$audit\forma-build\release\forma-mcp.exe" `
  --sdk-node-modules "$audit\mcp-sdk-client\node_modules" `
  --freecad-python 'C:\Program Files\FreeCAD 1.1\bin\python.exe' `
  --kreoda-cli "$audit\agent-baseline\bin\kreoda.mjs" `
  --kreoda-core $kreodaCore `
  --forma-source "$audit\forma-5cecae8" `
  --out '.codex\tmp\paired-cad'
```

Add `--kreoda-core PATH` if the baseline CLI cannot locate its native core. Use `--only P01-box` for a single live candidate pair. Without `--only`, default run is 50 tasks × 2 engines × configured attempts. No retry is made for provider HTTP errors or timeouts.

The staged `agent-baseline` directory contains the compiled JavaScript CLI but no native core executable. A live run in this workspace needs a compatible `kreoda-core.exe` supplied with `--kreoda-core PATH` or `KREODA_CORE`.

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

The paired pilot is one P01 execution, not a suite or performance result. Its FreeCAD geometry measurements matched for both engines; Forma emitted `FINAL`, Kreoda did not. See [pilot evidence](paired-pilot-2026-12-05.json) and the [benchmark overview](README.md).
