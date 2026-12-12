---
name: kreoda-cad
description: Create, edit, inspect, validate, render, 3D-print-check and export parametric CAD models with Kreoda's headless KML/MCP interface.
license: MIT
---

# Kreoda CAD skill

Use this when the user asks for a mechanical part, enclosure, bracket, gear,
fixture, assembly, 3D-printable object, or a change to an existing Kreoda/ICAD
model. Do not hand-author STL/OBJ vertices. Author a small KML program and let
the OCCT B-Rep kernel build it.

## Prerequisites

- `kreoda` is on PATH (or `node <repo>/packages/agent/bin/kreoda.mjs`).
- `KREODA_CORE` points at `kreoda-core`/`kreoda-core.exe`, or the repo build
  layout is intact.
- Run `kreoda spec` once. Load `kreoda spec kml`, `selectors`, `print` only when
  the task needs them.

## Workflow

1. **State requirements numerically.** Dimensions in mm, hole diameters,
   clearances, wall thickness, fit, print process. If a critical dimension is
   missing, choose a conservative standard value and say so; do not silently
   invent tolerances.
2. **Write one KML program.** Use Z-up: `box(width, depth, height)`.
   Name the main shape. Use `@label` on features you will edit later.
3. **Include mandatory asserts** for every hard requirement. The whole native
   transaction rolls back if any fails.
4. **Call `model`** (MCP) or `kreoda eval` (CLI) with the program. With
   `analyze:true`, MCP returns validity, volume and dimensions in the same
   response.
5. **Inspect only what is uncertain** (`volume`, `bbox`, `faces`, `thickness`,
   `interference`, `select`).
6. **Correct incrementally**: `set body.width = 120`, `set h1.diameter = 10`.
   Re-run the relevant asserts. Do not rebuild unrelated features.
7. **Export** with verification. **Render** only when the user or a multimodal
   model needs an image; always keep the structured checks as truth.
8. For print work, run `print-check` with an explicit printer/material profile.
   Report exact/heuristic/estimate labels; never claim structural safety.

## Compact KML reference

```kml
kml 1
units(mm)
w = 100
d = 60
h = 30

body =
  box(w, d, h)
  |> fillet(edges.vertical, r=3)
  |> shell(t=2, open=faces.top)
  |> holes(d=4, at=[(-40,-20),(40,-20),(-40,20),(40,20)]) @mount

assert valid(body)
assert width(body) == 100mm
assert height(body) == 30mm
assert thickness(body) >= 2mm
assert hole_count(body) == 4
assert diameter(holes(d=4)) == 4mm

export(body, "part.step")
```

Surface pipeline: `profile |> surface_extrude(d=10) |> surface_thicken(t=2)`;
also `surface_revolve`, `surface_loft(profile2,...)`, `surface_sweep(path)`,
`surface_offset`, `surface_sew`, `surface_trim`, `surface_extend`.
Sketch placement for loft/sweep: `polygon(..., offset=20)` or
`polyline(..., plane=xz)`; sweep needs the profile plane to contain the path
start and be perpendicular to its initial tangent. `faces.all` is valid when a
surface has one face; `edges.top|bottom` disambiguate a boundary rim.

Selectors: `faces.top|bottom|side|planar|cylindrical(d=)|parallel_to(axis.z)`,
`edges.vertical|horizontal|outer|circular|top|bottom`, `holes(d=6)`.

## MCP calls

- `model {script, incremental?, analyze?}` — atomic; returns revision, changed
  symbols, asserts, export checks and optional B-Rep analysis.
- `inspect {method, params}` — `summary`, `volume`, `bbox`, `thickness`,
  `interference`, `faces`, `edges`, `select`, `validate`.
- `transaction {action}` — `begin`, `commit`, `rollback`, `undo`, `redo`,
  `checkpoint`, `restore`, `status`.
- `export {format,path,verify,render?,blueprint?}`.
- `spec {topic?}` — progressive docs.

For a document already open in Desktop, use MCP in `--relay` mode and
reference the existing persistent feature with `feature("persistent-id")`.
Desktop owns its file operations in that shared session.

## Error handling

Read the stable code and line/column. Never retry the identical call.
- `KML_SELECTOR_EMPTY` → run `inspect` faces/edges and refine the selector.
- `KML_SELECTOR_AMBIGUOUS` → the detail lists persistent IDs; choose a narrower
  selector or a specific `referenceId`.
- `KML_ASSERT_FAILED` → nothing committed. Fix the geometry or the requirement.
- `KML_REBUILD_REQUIRED` → the change alters topology, not a scalar parameter;
  perform an explicit fresh evaluation/checkpoint instead of forcing it.
- `FILLET_FAILED`/`SHELL_FAILED`/`HOLE_FAILED` → radius/thickness/diameter is
  too large for the local geometry; reduce it and retry.
- `EXPORT_*` → read the failed check; do not report a successful export.

## Rules

- B-Rep is authoritative; never edit tessellation triangles.
- Keep units and Z-up explicit.
- Do not claim a measurement you did not query.
- Do not claim a live/agent benchmark result unless it was actually run.
- Do not use Forma source or grammar; KML is original.
