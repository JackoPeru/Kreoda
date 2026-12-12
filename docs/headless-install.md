# Headless installation — Windows and Ubuntu Server

Kreoda headless requires **Node.js 22+**, the **native OCCT core**, and no
Electron, display server or GPU. The core is the same `kreoda-core` binary used
by Desktop; the headless package is a client of it.

## 1. Build the native core

### Windows (verified on this machine)

Prerequisites: Visual Studio 2022 C++ tools, CMake ≥ 3.28, vcpkg (manifest mode
with the committed baseline), Node.js 22+.

```powershell
cd <repo>
cmake -S native/kreoda-core -B native/kreoda-core/build `
  -DCMAKE_TOOLCHAIN_FILE=<vcpkg>/scripts/buildsystems/vcpkg.cmake `
  -DVCPKG_TARGET_TRIPLET=x64-windows-release `
  -DCMAKE_BUILD_TYPE=Release
cmake --build native/kreoda-core/build --config Release
.\native\kreoda-core\build\Release\kreoda-core.exe --self-test
```

The Release directory contains the OCCT DLLs. `KREODA_CORE` can point to the exe
from anywhere; otherwise `kreoda` searches `native/kreoda-core/build/Release`,
`build/`, and the CLI directory.

### Ubuntu Server 22.04/24.04 (source path; not executed on this host)

```bash
sudo apt update
sudo apt install -y build-essential cmake ninja-build git curl unzip pkg-config autoconf autoconf-archive automake libtool \
  libgl1-mesa-dev libx11-dev libxext-dev libxrender-dev libxi-dev \
  libxfixes-dev libxrandr-dev libxcursor-dev libfontconfig1-dev \
  libfreetype6-dev libpng-dev libtbb-dev
# Install vcpkg once; the manifest pins OCCT 8.0.1, flatbuffers, gtest,
# lib3mf, minizip-ng, nlohmann-json, Eigen and Boost.
git clone https://github.com/microsoft/vcpkg.git ~/vcpkg
~/vcpkg/bootstrap-vcpkg.sh
cmake -S native/kreoda-core -B native/kreoda-core/build -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_TOOLCHAIN_FILE=$HOME/vcpkg/scripts/buildsystems/vcpkg.cmake
cmake --build native/kreoda-core/build
./native/kreoda-core/build/kreoda-core --self-test
```

Do not use `-DKREODA_ALLOW_STUB_CORE=ON` for a real deployment; that builds a
non-CAD stub and is intentionally gated.

## 2. Install the headless package

From the repository (the package is TypeScript, no native Node addons):

```bash
node --version            # >= 22
node node_modules/typescript/bin/tsc -p packages/agent/tsconfig.json
node packages/agent/bin/kreoda.mjs --version
```

For a system command:

```bash
sudo ln -s "$PWD/packages/agent/bin/kreoda.mjs" /usr/local/bin/kreoda
sudo chmod +x packages/agent/bin/kreoda.mjs
export KREODA_CORE="$PWD/native/kreoda-core/build/Release/kreoda-core"   # Windows
# export KREODA_CORE="$PWD/native/kreoda-core/build/kreoda-core"         # Linux
```

To assemble a portable installation, pass the compiled agent directory, the
matching native core, and a new destination. The Windows build's DLLs must be
beside the native executable before packaging.

```bash
node scripts/package-headless.mjs packages/agent native/kreoda-core/build/kreoda-core ./headless-bundle
node ./headless-bundle/bin/kreoda.mjs --version
```

On Windows, pass `native/kreoda-core/build/Release/kreoda-core.exe`. The bundle
requires Node.js 22 or later. On Linux, install the system libraries listed by
`ldd headless-bundle/native/kreoda-core` for the target distribution. The launcher
locates the bundled native core when run from another working directory.

## 3. First model and checks

```bash
kreoda spec
kreoda eval packages/agent/examples/enclosure.kml \
  --project ./enclosure.icad --out . --json
kreoda validate ./enclosure.icad --json
kreoda inspect ./enclosure.icad summary --json
kreoda print-check ./enclosure.icad --profile bambu-x1c --material pla \
  --visual ./print-map.png --json
kreoda export ./enclosure.icad --format step --out ./enclosure.step
kreoda render ./enclosure.icad --out ./views.png --views iso,front,top,right
kreoda render ./enclosure.icad --out ./blueprint.svg --blueprint
```

Exit codes: `0` success; `2` validation/assert failure; `3` usage; `4` CAD
execution; `5` IO; `6` agent provider failure.

## 4. MCP configuration

Use `node /absolute/path/packages/agent/bin/kreoda.mjs mcp
--project /absolute/path/model.icad --workdir /absolute/path/work`.
See `clients/mcp/` for Claude Code/Desktop, Codex, Hermes and generic
OpenAI-compatible examples. The server speaks MCP over stdio; it never opens a
network listener by default.

To co-edit the open Desktop document, enable the Desktop session listener and
use a trusted device identity provisioned through its existing `pair` flow.
Provide that device's ID and credential as environment variables in the process
that launches MCP.

```text
KREODA_RELAY_DEVICE_ID
KREODA_RELAY_CREDENTIAL
node /absolute/path/packages/agent/bin/kreoda.mjs mcp --relay ws://127.0.0.1:PORT --workdir /absolute/path/work
```

Use the Desktop PC's assigned private IPv4 address when its LAN listener
also serves Quest and the agent runs on the PC. A remote agent needs a TLS
WebSocket endpoint or an encrypted tunnel terminating at loopback. The same
`--relay` option works for the autonomous `agent` command.

Live operations modify the authoritative Desktop session. The owner can
inspect staged changes and other clients see the committed revision.
Desktop owns opening, saving and exporting the project. Local CPU rendering
is available through MCP.

Security defaults:

- reads are limited to explicit paths; generated artifacts must stay under the
  configured workdir unless `--allow-outside` is passed deliberately;
- KML cannot execute shell commands, read arbitrary files or make network calls;
- source/statement/iteration/points/hole limits are enforced;
- no credentials are written to project state or tool results.

## 5. Long-running service (Ubuntu example)

```ini
# /etc/systemd/system/kreoda-mcp.service
[Unit]
Description=Kreoda headless MCP
After=network.target

[Service]
User=kreoda
WorkingDirectory=/srv/kreoda
Environment=KREODA_CORE=/srv/kreoda/native/kreoda-core/build/kreoda-core
Environment=KREODA_MCP_PROJECT=/srv/kreoda/projects/model.icad
ExecStart=/usr/bin/node /srv/kreoda/packages/agent/bin/kreoda.mjs mcp --workdir /srv/kreoda/projects
Restart=on-failure
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/srv/kreoda/projects

[Install]
WantedBy=multi-user.target
```

MCP over stdio is normally launched by the agent host (Claude Code, Codex,
Hermes), not exposed as a public TCP service. For LAN/Quest collaboration use
the existing authenticated Kreoda session bridge; do not expose an
unauthenticated MCP socket.

## 6. Offline use

The core, KML, validation, renderer and exporter require no network. The only
network feature is the optional OpenAI-compatible agent provider
(`KREODA_LLM_BASE_URL`), which can point to a local llama.cpp/Ollama/vLLM
endpoint. MCP clients that support local tools work offline.

## 7. Verification commands

```bash
# AI layer
node --test --test-concurrency=1 packages/agent/dist/test/

# Native kernel (after a test build)
ctest -C Release --output-on-failure -j 4

# Managed clients (existing Desktop/Quest/Hermes contracts)
node scripts/run-dotnet-tests.mjs

# Kernel benchmark (50 tasks)
node packages/agent/bin/kreoda.mjs bench kernel --out ./bench-results/kernel
```

The portable x64 Linux bundle and test evidence are available from the
[Ubuntu 24.04 headless workflow](https://github.com/JackoPeru/Kreoda/actions/runs/48871077937).
The [acceptance report](phase-17-acceptance-gates.md) records current hardware,
client and live-model coverage.

## 8. Reproduce the paired CAD benchmark

Build the agent package and the native Kreoda core first. Build the Forma MCP
executable from revision `5cecae80d791c63d0e9524996b51a3183d6f472c`.
Use an installation of FreeCAD whose Python can import `FreeCAD`, `Import`
and `Part`, and provide an SDK install with
`@modelcontextprotocol/sdk` 1.32.2. Set `KREODA_LLM_BASE_URL` and
`KREODA_LLM_MODEL` to the same OpenAI-compatible provider and model for all
candidates. Use `KREODA_LLM_API_KEY` only if that provider requires it.

```bash
node scripts/bench-compare-cad.mjs \
  --forma-mcp "<path-to-forma-mcp>" --forma-source "<forma-checkout>" \
  --sdk-node-modules "<path-to-sdk-node_modules>" --freecad-python "<freecad-python>" \
  --kreoda-core "<compiled-core>" --out .codex/tmp/paired-benchmark \
  --attempts 3 --iterations 3 --max-tokens 1024
```

For a pilot, add `--only P01-box --attempts 1` in place of the three-attempt
setting. Every run creates a new directory with configuration, tool traces,
binary hashes, the STEP artifacts FreeCAD measured, and the scoring report.
The report keeps unavailable measurements out of the eligible denominators.

On HTTP 429 the process writes `report.json` and `resume.json`, then exits
with status 75. After the reported `Retry-After` time, rerun with the original
options and replace `--out` with `--resume <run-directory>`. The runner checks
the provider, selected tasks and runtime identities. Completed candidates
keep their scores and interrupted candidates keep their original ordinals.
Each execution try has its own artifact directory.

Pass `--slicer-exe`, `--slicer-machine`, `--slicer-process` and
`--slicer-filament` to enable the two print fixtures. Use complete Bambu
Studio presets. The runner exports a separate STL per candidate, slices with
support enabled and disabled, and records the G-code, time and filament
annotations. The test ends at G-code generation.

The runner samples the MCP process and its descendants during model calls
when the selected Python has `psutil` installed. Set `KREODA_BENCH_PYTHON`
to an absolute Python path to select that environment. Candidate reports
record the peak resident bytes, sample count and interval. The sampled result
can miss short peaks, and summing process RSS can count shared pages more
than once.
