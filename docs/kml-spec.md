# Kreoda Modeling Language — KML 1

KML is Kreoda's original declarative CAD language for language models. It is
not Forma-Pipe and does not share its code, grammar or parser. KML compiles to
Kreoda's existing typed command system and executes on the authoritative OCCT
B-Rep kernel; it never owns geometry.

Status: implemented in `packages/agent/src/kml/` (lexer, parser, static
validator, runtime, semantic selectors, transaction boundary). Formal grammar:
[`kml.ebnf`](grammar/kml.ebnf) and constrained-decoding grammar
[`kml.gbnf`](grammar/kml.gbnf).

## Design goals

- Token-efficient, one operation per line, pipe composition.
- Z-up millimetres by default; explicit unit suffixes.
- Deterministic validation before mutation.
- Symbolic topology selectors backed by persistent OCAF/TNaming IDs, never
  array indices.
- Mandatory assertions evaluated by the kernel, with whole-transaction
  rollback on failure.
- Incremental edits lower to `SetFeatureParameter`, preserving feature graph
  history and dependent regeneration.
- Every operation is a typed Kreoda command; the AI path is not a second CAD
  engine.

## Program

```kml
kml 1
units(mm)

width = 100
depth = 60
height = 30
wall = 2

body =
  box(width, depth, height)
  |> fillet(edges.vertical, r=3)
  |> shell(t=wall, open=faces.top)
  |> holes(d=4, at=[(-40,-20),(40,-20),(-40,20),(40,20)]) @holes

assert valid(body)
assert width(body) == 100mm
assert height(body) == 30mm
assert thickness(body) >= 2mm
assert hole_count(body) == 4

export(body, "enclosure.step")
render(body, path="enclosure.png", views=["iso","front","top","right"])
```

Comments are `#` or `//`. Newlines separate statements. A pipeline may continue
on the next line when the next token is `|>`. A header is optional and defaults
to version 1.

## Units

`units(mm|cm|m|in)` sets the meaning of bare numeric literals. The default is
mm. Suffixes are always available: `3mm`, `2.5cm`, `0.1in`, `45deg`, `0.785rad`.
Lengths compile to millimetres; angles compile to degrees. Bare numbers inside
angle parameters are degrees.
Scientific notation is available for finite values, including tolerances
such as `1e-6` and dimensions such as `1e-3mm`.

## Values and expressions

- numbers, strings (`"part"`), booleans, arrays, objects (`{k: v}`), tuples
  (`(x,y)` is an array literal)
- arithmetic `+ - * / %`, comparisons `== != < <= > >=`, boolean `and or not`
- functions `min max abs round floor ceil sqrt sin cos tan rad deg pow str len`
- user functions:
  ```kml
  fn plate(w, d = 20, t = 3) {
    p = box(w, d, t)
    return p
  }
  ```
- `for i in 0..3 { ... }` (bounded to 64 iterations)
- `if cond { ... } else { ... }`

## Shape constructors

| KML | B-Rep feature |
|---|---|
| `box(width, depth, height)` | native Box, X × Y × Z |
| `cylinder(radius, height)` | native cylinder along +Z |
| `sphere(radius)` | native sphere |
| `polygon([(x,y), ...], plane=xy|xz|yz, offset=)` | constrained-free sketch with a closed polyline |
| `polyline([(x,y), ...], plane=xy|xz|yz, offset=)` | open sketch wire (sweep paths, profile edges) |

`offset=` places the sketch on a parallel datum plane, offset along that plane's
normal (XY: +Z, XZ: -Y, YZ: +X). It is the only 3D sketch placement KML 1
exposes; free origin/orientation sketches are not yet modelled.

KML is **Z-up**: width is X, depth is Y, height is Z.

## Pipeline operations

| KML | Native command | Notes |
|---|---|---|
| `extrude(distance)` | CreateExtrude | requires a polygon/profile |
| `revolve(angle=360)` | CreateRevolve | axis = sketch local X, angle in (0,360] |
| `union(other)` / `subtract(other)` / `intersect(other)` | CreateBoolean | `fuse` / `cut` / `common`; the consumed tool body is hidden |
| `fillet(edges, r=)` | CreateFillet | selector must resolve to edges |
| `chamfer(edges, d=)` | CreateChamfer | selector must resolve to edges |
| `shell(t=, open=faces.top)` | CreateShell | `open` may be a face selector or list-like selector |
| `hole(d=, at=(x,y), face=faces.top, through=true, depth=)` | CreateHole | `at` is centred on the face by default, in mm |
| `holes(d=, at=[...], face=, through=, depth=)` | CreateHolePattern | up to 4 points per native pattern; larger sets split inside one transaction |
| `mirror(axis.x|y|z)` | CreateMirror | new mirrored body, source preserved |
| `linear(count, spacing, axis)` | CreateBodyPattern | count 2..64; source consumed by the pattern |
| `circular(count, angle, axis)` | CreateCircularBodyPattern | count 2..64 |
| `translate(x,y,z)` / `rotate(rx,ry,rz)` / `place(...)` | CreateInstance | moves the displayed object; source body hidden |
| `surface_extrude(d=)` | CreateSurfaceExtrude | profile -> open surface body |
| `surface_revolve(angle=, axis=)` | CreateSurfaceRevolve | profile -> revolved surface |
| `surface_loft(profile2, ...)` | CreateSurfaceLoft | 2..128 profile sketches |
| `surface_sweep(path)` | CreateSurfaceSweep | profile + path sketch |
| `surface_offset(d=)` | CreateSurfaceOffset | offset a surface body |
| `surface_sew(other, ..., makeSolid=true)` | CreateSurfaceSew | sew surface bodies, optionally solid |
| `surface_trim(tool=, keep=faces, uv=[u,v])` | CreateSurfaceTrim | keep a face region; `faces.all` is valid for single-face surfaces |
| `surface_extend(edge=edges.outer, d=)` | CreateSurfaceExtend | extend one boundary edge; `edges.top`/`edges.bottom` disambiguate rims |
| `surface_thicken(t=)` | CreateSurfaceThicken | surface -> solid |
| `thread(major=, pitch=, length=, internal=false, center=)` | CreateThread | native swept helical B-Rep; ISO metric basic-profile geometry, ISO-derived flats and depths; tolerance classes not modeled |
| `offset(...)` | not exposed as a generic solid offset | use surface_offset/surface_thicken or shell |

Optional `@label` binds the resulting feature so later statements and edit-only
scripts can address it:

```kml
body = box(50, 30, 10) |> hole(d=8, at=(0,0)) @h1
assert diameter(h1) == 8mm
```

Surface example:

```kml
profile = polygon([(0,0),(40,0),(40,20),(0,20)], plane=xy)
sheet = profile |> surface_extrude(d=10)
assert valid(sheet)
assert area(sheet) > 0
part = sheet |> surface_thicken(t=2)
assert valid(part)
assert volume(part) > 0
```

Loft/sweep example with datum-offset profiles:

```kml
lower = polygon([(0,0),(20,0),(20,10),(0,10)])
upper = polygon([(5,2),(15,2),(15,8),(5,8)], offset=20)
loft = lower |> surface_loft(upper)
assert valid(loft)
assert area(loft) > 0

path = polyline([(0,0),(0,20),(4,24)], plane=xz)
swept = polygon([(0,0),(0,8),(5,8),(5,0)]) |> surface_sweep(path)
assert valid(swept)
assert area(swept) > 0
```

A surface body is an open shell; `volume` is not meaningful until it is
thickened/sewn into a solid. Validation reports that distinction.

## Semantic selectors

Selectors are resolved at runtime against the current tip through
`findFaces`/`findEdges` and persistent IDs.

Faces: `faces.all`, `faces.top`, `faces.bottom`, `faces.side`,
`faces.planar`, `faces.cylindrical`, `faces.spherical`, `faces.conical`,
`faces.toric`, `faces.parallel_to(axis.z)`, `faces.perpendicular_to(axis.z)`,
`faces.cylindrical(radius=5)` or `(diameter=10)`.

Edges: `edges.all`, `edges.vertical`, `edges.horizontal`, `edges.outer`,
`edges.inner`, `edges.circular`, `edges.linear`, `edges.top`, `edges.bottom`,
`edges.parallel_to(axis.z)`.
Terms chain: `edges.vertical.outer`.
Direction calls take an axis by position or with `axis=`. Parallel comparisons
include opposite directions. Face calls use planar normals and edge calls use
straight edge directions. For a directional filter after a preset, use
`edges.linear.parallel_to(axis.z)`.

Holes: `holes(d=6)` resolves Hole/HolePattern features on the current body and
returns their feature data; it is intended for assertions and counts, not as an
edge/face set.

`top`/`bottom` mean a planar face whose normal is ±Z, at the highest/lowest
centroid. `side` means a planar face perpendicular to Z. `outer` means an edge
touching the body bounding box. Ambiguity is never silently resolved: the
runtime returns `KML_SELECTOR_AMBIGUOUS` with candidate persistent IDs; empty
sets return `KML_SELECTOR_EMPTY` with a hint.

## Assertions

Assertions are mandatory by default. The complete model operation runs in one
core transaction; any failed assert rolls back every feature and revision.

- `valid(shape)` — kernel B-Rep validation
- `volume(shape)`, `area(shape)`, `bbox(shape)`, `mass(shape, density=)`
- `width/depth/height(shape)` — bounding dimensions along X, Y and Z respectively
- `thickness(shape)` / `wall_thickness(shape)` — sampled OCCT minimum thickness
- `diameter(selector|feature|shape)`
- `hole_count(shape, d?)`
- `distance(a,b)`, `clearance(a,b)` — minimum B-Rep distance
- `no_interference(a,b)` — OCCT common-volume analysis
- `symmetry(shape, axis.x|y|z)` — bounded mesh symmetry about the shape's
  bounding-box centre plane (declared approximate)
- `near(a,b,tol)`, `greater(a,b)`, `less(a,b)`

Numeric `==` uses a measurement tolerance of 1e-9 relative (not IEEE bit
equality). Use `near` for an explicit tolerance.

A failed top-level numeric comparison can report `comparison` with the
evaluated operands and any tolerance used. For example, when a 20 mm high
part fails `assert near(height(body),40,0.01)`, the MCP `model` response reports
`actual: 20`, `expected: 40` and `tolerance: 0.01` with `operator: "near"`.

## Incremental edits

Two forms preserve the feature graph:

```kml
set body.width = 120
set h1.diameter = 10
```

MCP `inspect` with `method: "features"` includes `kmlLabels` on rows that
have a matching label in the current KML state. Use a label from the target
row in a `model` call with `incremental: true`.

The runtime resolves the symbol from the KML state in the ICAD manifest,
walks the parameter history from the current tip,
and calls the native `SetFeatureParameter`. Rebuilds propagate through the
existing feature DAG; unchanged features are not recreated. Re-evaluating a
polygon or polyline also reuses its existing sketch when the saved model and
plane match. The runtime verifies the dependent operation before reusing its ID.
Structural changes
(selector/topology changes) return `KML_REBUILD_REQUIRED` instead of silently
destroying history. A full re-evaluation is explicit (`--rebuild` in the CLI,
which checkpoints first). A failed rebuild leaves the previous ICAD intact.
Older projects can load a companion `<project>.kmlstate.json` when their
manifest has no KML state. A subsequent save embeds the state in ICAD.

Bind a feature already present in the document by its persistent ID from
`inspect`. This also works when MCP attaches to an existing Desktop session.

```kml
part = feature("desktop-feature-id")
set part.width = 120mm
```

## Exports and rendering

`export(shape, "file.ext")` supports `.icad`, `.step`/`.stp`, `.stl`, `.3mf`,
`.obj`, `.gltf`, `.glb`. Export runs after commit and is verified by an
independent parser plus a fresh-kernel re-import (units, bbox, volume,
manifoldness, analytic surfaces).

`render(shape, path="out.png", views=["iso"], width=1200, height=900, ...)`
generates CPU PNGs without a GPU or Electron. Recognised options include
`views`, `width`, `height`, `mode` (`shaded|wireframe|xray`), `section`
(`{axis,offsetMm}`), `explode` (mm), `highlight` (persistent face ids) and
`blueprint` (SVG).

## Component generators

These are original parametric generators composed from the same typed
operations, not static models:

- `gear(module, teeth, thickness, bore=0, pressureAngle=20)` — spur gear with
  a concentric bore. The pressure angle in degrees controls the width at the
  root and tip. At the nominal pitch radius, tooth thickness is half the
  circular pitch. Straight segments approximate the flanks and the transition
  below the base circle. A profile requires positive
  tip width and a gap between adjacent teeth at the root. [Tooth-width formula](https://mechanics.ju.se/MachineElements/spur-gears.html#tooth-thickness)
- `dovetail(width, height, depth, neck=)` — block with a trapezoidal cutter.
- `bearing_seat(od, id, width, plate=, thickness=)` — pocket + through bore.
- `snap_hook(length, base=, height=, hook=, thickness=)` — box-built cantilever.
- `hinge(length=, width=, plate=, barrel=, pin=)` — knuckle leaf + pin bore.
- `threaded_rod(diameter, pitch, length, minor=, segments=)` — fast external
  **square-thread approximation** built from a minor-diameter B-Rep cylinder
  fused with stepped helical ribs.
- `threaded_hole(diameter, pitch, depth, block=, minor=, segments=)` /
  `threaded_nut(...)` — internal square-thread approximation in a nut block
  (major-diameter bore + stepped helical rib fused into the wall). Flanks are
  faceted per segment and are **not** an ISO/metric V-thread surface.
- `thread(major=, pitch=, length=, internal=false, center=(x,y))` — native
  swept helical B-Rep with ISO metric basic-profile geometry and ISO-based depth
  approximations. Applied to a minor-diameter cylinder or, with
  `internal=true`, to a block with a major-diameter bore. Exact flank-angle
  certification, tolerance classes and rounded roots remain open.

## Error model

Every diagnostic has a stable code and source position. Runtime failures carry
the failing feature, selector candidates, measured/required values where
available, and suggested corrections. Error codes include:

`KML_PARSE`, `KML_LEX`, `KML_UNIT`, `KML_TYPE`, `KML_UNDEFINED`,
`KML_SELECTOR_EMPTY`, `KML_SELECTOR_AMBIGUOUS`, `KML_ID_CONFLICT`,
`KML_REBUILD_REQUIRED`, `KML_ASSERT_FAILED`, `KML_PATH`, `KML_LIMIT`,
`KML_THREAD`; core codes such as `FILLET_FAILED`,
`SHELL_FAILED`, `HOLE_FAILED`, `BOOLEAN_FAILED` are passed through.

## Limits

- 256 KiB source, 500 statements, 64 loop iterations, 512 polygon points,
  64 holes per call, 16 recursion depth.
- Network, filesystem reads, shell execution and arbitrary code are not
  expressible in KML. Exports are path-confined unless explicitly allowed.
- Hidden-line removal in SVG blueprints is raster-approximate and labelled.
- Gear flanks and symmetry are approximations and are labelled as such by the
  runtime warnings.
- `thread(...)` is a native swept helical B-Rep with ISO metric basic-profile geometry and ISO-derived flats and depths; exact 60-degree flanks are covered by a profile-wire regression test; tolerance classes and rounded roots remain open. The generator helpers
  `threaded_rod`/`threaded_hole` are faster stepped square-thread
  approximations.
