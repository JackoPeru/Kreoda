# Kreoda

Hybrid native/web desktop CAD — **B-Rep parametric core, direct manipulation, intent inference** (see `KREODA_ARCHITECTURE_AND_BUILD_SPEC.md`, the architecture contract).

```
Electron 44 + React 19.3 + Vite 8 + Tailwind 4 + Three.js
        │  FlatBuffers framed IPC (stdin/stdout, protocolVersion = 1)
        ▼
C++17 kreoda-core sidecar — OCCT 8.0.1 + OCAF/TNaming + PlaneGCS + lib3mf
```

## Layout (§38)

```
kreoda/
├ apps/desktop/          # Electron + React + Three.js viewport
├ native/kreoda-core/       # C++17 sidecar (owns canonical model, §9)
├ packages/
│  ├ protocol/           # TS framing + zod validation + types
│  ├ command-schema/     # typed command registry schemas (§19)
│  ├ units/              # mm/rad canonical units + parsing (§43)
│  └ plugin-sdk/         # sandboxed JS plugin API (§47)
├ schemas/cad_protocol.fbs
├ scripts/
└ docs/
```

## Prerequisites (Windows first, §1)

- Node.js 22+, pnpm 10 (`npm install -g pnpm`)
- CMake 3.28+, MSVC 2022 (BuildTools ok) + Windows SDK
- vcpkg (manifest mode, baseline committed in `native/kreoda-core/vcpkg.json`)
- FlatBuffers compiler `flatc` (via vcpkg / pip) for regenerating IPC bindings

## Quick start (Phase 0 bootstrap)

```powershell
pnpm install
pnpm --filter @kreoda/desktop dev     # Vite renderer only
pnpm --filter @kreoda/desktop start   # Electron + sidecar

# Native core (first configure downloads OCCT 8.0.1 — large, one-time):
cmake -S native/kreoda-core -B native/kreoda-core/build -DCMAKE_BUILD_TYPE=Release
cmake --build native/kreoda-core/build --config Release
.\native\kreoda-core\build\Release\kreoda-core.exe --self-test
```

Release builds require the real OCCT kernel: without OCCT the configure step fails unless you explicitly opt in with `-DKREODA_ALLOW_STUB_CORE=ON`, and a stub core must never ship.

Session protocol is decision B (JSON control plane + FlatBuffers mesh data plane, `protocolVersion = 1`): see `docs/SESSION_PROTOCOL_DECISION.md` and `schemas/session-control-v1.json`. Quest is a session client of the authoritative core, never a second CAD implementation.

## Headless AI CAD (Phase 17)

`packages/agent` adds KML 1, MCP, a CLI, semantic inspection, deterministic
validation, CPU rendering, FDM checks, verified export and the autonomous loop,
all on the same authoritative OCCT/OCAF core (no Electron, display or GPU):

```powershell
# build the AI layer (Node 22+)
node node_modules/typescript/bin/tsc -p packages/agent/tsconfig.json

node packages/agent/bin/kreoda.mjs spec
node packages/agent/bin/kreoda.mjs eval packages/agent/examples/enclosure.kml `
  --project .\enclosure.icad --out . --json
node packages/agent/bin/kreoda.mjs inspect .\enclosure.icad summary --json
node packages/agent/bin/kreoda.mjs print-check .\enclosure.icad --json
node packages/agent/bin/kreoda.mjs export .\enclosure.icad --format step --out .\part.step
node packages/agent/bin/kreoda.mjs mcp --project .\enclosure.icad --workdir .
```

Read: [KML spec](docs/kml-spec.md) · [headless architecture](docs/phase-17-ai-first-headless-architecture.md) ·
[install](docs/headless-install.md) · [MCP configs](clients/mcp/) ·
[acceptance gates](docs/phase-17-acceptance-gates.md) · [vs Forma](docs/kreoda-vs-forma.md) ·
[final report](docs/phase-17-final-report.md). `AGENTS.md`, `llms.txt` and
`docs/skills/kreoda-cad/SKILL.md` are the agent entry points.

## Release packaging

For installers distributed through the in-app updater, follow the
[signed Desktop release procedure](docs/phase-8-updater-handoff.md).

```powershell
pnpm --filter @kreoda/desktop package
pnpm --filter @kreoda/desktop make
```

`electron-forge package/make` requires a hoisted install layout with pnpm:
`pnpm config set node-linker hoisted` (or `echo "node-linker=hoisted" >> .npmrc`)
followed by a fresh `pnpm install`. Dev, unit tests and Playwright E2E all
run on the default isolated layout.

### Windows Authenticode signing (opt-in)

Install the release certificate, with its private key, in the current user's
`Cert:\CurrentUser\My` store. Then set its 40-character hexadecimal thumbprint
and run Forge from PowerShell:

```powershell
$env:KREODA_WINDOWS_SIGNING_THUMBPRINT = "0123456789ABCDEF0123456789ABCDEF01234567"
pnpm --filter @kreoda/desktop package
# or, to also produce the Squirrel installer and ZIP:
pnpm --filter @kreoda/desktop make
Remove-Item Env:KREODA_WINDOWS_SIGNING_THUMBPRINT
```

The value must contain exactly 40 hex characters, with no surrounding spaces;
an empty value fails. Without this variable, development and CI packaging keep
their existing unsigned behavior. `package` signs and verifies packaged
executables. `make` also verifies the Squirrel `Setup.exe` and the signed
`Kreoda.exe` inside ZIP/NuGet archives. Signing uses SHA-256 with the default
RFC 3161 timestamp endpoint; Forge fails if the selected signer, signature, or
timestamp is missing or invalid. No PFX or password is required. The opt-in
path rejects legacy `WINDOWS_CERTIFICATE_FILE` or
`WINDOWS_CERTIFICATE_PASSWORD` variables so the thumbprint remains the only
certificate identity input.

## Architecture rules (from spec, non-negotiable)

1. Canonical model is **B-Rep (OCCT)**, never triangles (§0.1).
2. **Never persist face/edge array indices** — OCAF/TNaming + semantic fallback (§3–§4).
3. UI never owns authoritative CAD state (§0.3, §9).
4. Every operation is a **typed command**; AI emits only validated commands (§0.4–0.5).
5. Preview ≠ commit; one drag = one Undo step (§0.6, §12–§13).
6. Renderer never runs CAD; core never knows Three.js (§67). No `fs`/`child_process` in renderer (§48).
7. IPC versioned (`protocolVersion = 1`), binary meshes only (§8, §14).

## Build phases

Phase 0 (this bootstrap): monorepo → Electron window → Three.js viewport → sidecar `GetCoreInfo` ping/pong → CI green.
Phase 1+: `CreateBox` B-Rep loop → topology selection → feature DAG → sketches (PlaneGCS) → solid features → beginner UX → NL commands → hardening (§61).

## Licensing notes

- OCCT: LGPL-2.1 + exception — link **shared** in proprietary builds, ship notices (§2.2).
- PlaneGCS (FreeCAD): LGPL-2.1 — keep behind `ISketchSolver`, own shared lib (§5).
- FlatBuffers/Manifold: Apache-2.0. SolveSpace: GPLv3 — **do not link** in proprietary builds (§5.2).
- JSketcher: do not copy without licensing review (§6.3).
