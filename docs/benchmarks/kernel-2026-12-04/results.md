# Kreoda kernel benchmark

Started: 2026-12-04T21:32:47.485Z
Result: **50/50** (100.0%)
Holdout: 2/2

| Task | Category | Difficulty | Result | Time | Notes |
|---|---|---|---|---|---|
| P01-box Precision box | primitives | easy | PASS | 0.20 s |  |
| P02-cylinder Cylinder | primitives | easy | PASS | 0.18 s |  |
| P03-sphere Sphere | primitives | easy | PASS | 1.10 s |  |
| P04-lprofile L-profile extrusion | primitives | medium | PASS | 0.33 s |  |
| P05-hole Through hole | primitives | easy | PASS | 0.25 s |  |
| P06-fourholes Four-hole pattern | primitives | medium | PASS | 0.38 s |  |
| P07-fillet Vertical edge fillets | primitives | medium | PASS | 0.29 s |  |
| P08-chamfer Vertical chamfers | primitives | medium | PASS | 0.23 s |  |
| C09-enclosure Open enclosure | containers | medium | PASS | 0.30 s |  |
| C10-tray Rounded tray | containers | medium | PASS | 0.45 s |  |
| C11-cup Cylindrical cup | containers | medium | PASS | 0.21 s |  |
| C12-bracket Wall bracket | household | medium | PASS | 0.45 s |  |
| C13-soapdish Soap dish with drain | household | medium | PASS | 0.51 s |  |
| C14-phonestand Phone stand | household | hard | PASS | 0.33 s |  |
| C15-planter Planter with drain | household | hard | PASS | 0.20 s |  |
| M16-bushing Bushing | mechanical | easy | PASS | 0.21 s |  |
| M17-flange Bolt flange | mechanical | medium | PASS | 0.39 s |  |
| M18-counterbore Counterbored hole | mechanical | medium | PASS | 0.27 s |  |
| M19-spacer Spacer | mechanical | easy | PASS | 0.21 s |  |
| M20-gear Parametric gear | mechanical | hard | PASS | 2.32 s |  |
| M21-dovetail Dovetail block | mechanical | medium | PASS | 0.26 s |  |
| M22-bearing Bearing seat | mechanical | hard | PASS | 0.34 s |  |
| M23-snap Snap hook | mechanical | hard | PASS | 0.36 s |  |
| M24-hinge Hinge leaf | mechanical | hard | PASS | 0.38 s |  |
| M25-thread Swept helical thread | mechanical | hard | PASS | 3.43 s |  |
| M26-pillow Pillow block | mechanical | hard | PASS | 0.17 s |  |
| M27-shaft Stepped shaft | mechanical | medium | PASS | 0.17 s |  |
| M28-keyway Keyway shaft | mechanical | hard | PASS | 0.18 s |  |
| A29-assembly Pin above plate | assemblies | medium | PASS | 0.19 s |  |
| A30-mirror Mirrored part | assemblies | medium | PASS | 0.18 s |  |
| A31-linear Linear body pattern | assemblies | medium | PASS | 0.29 s |  |
| A32-circular Circular body pattern | assemblies | hard | PASS | 0.21 s |  |
| A33-revolve Revolved ring | curves | hard | PASS | 0.15 s |  |
| A34-symmetric Symmetric plate | curves | medium | PASS | 0.20 s |  |
| A35-clearance 0.3 mm clearance | assemblies | medium | PASS | 0.20 s |  |
| I36-hole-edit Incremental hole edit | incremental | medium | PASS | 0.33 s |  |
| I37-wall-edit Incremental wall edit | incremental | medium | PASS | 0.28 s |  |
| I38-valid-edit Dimensional edit | incremental | easy | PASS | 0.20 s |  |
| I39-hole-param Hole parameter correction | correction | medium | PASS | 0.28 s |  |
| I40-drift Correct dimensional drift | correction | hard | PASS | 0.27 s |  |
| F41-printbracket Printable bracket | printing | hard | PASS | 0.26 s |  |
| F42-overhang Overhang awareness | printing | medium | PASS | 0.25 s |  |
| E43-stl STL export | interop | easy | PASS | 0.67 s |  |
| E44-3mf 3MF export | interop | easy | PASS | 1.19 s |  |
| E45-step Analytic STEP export | interop | medium | PASS | 0.34 s |  |
| E46-glb GLB export | interop | medium | PASS | 0.19 s |  |
| P47-grid Vented grid plate | printing | medium | PASS | 0.26 s |  |
| P48-fancover Fan cover | printing | hard | PASS | 0.30 s |  |
| X49-enclosure Complete enclosure | integration | hard | PASS | 0.48 s |  |
| X50-gearbox Gear and housing | integration | hard | PASS | 1.10 s |  |

## Category pass rates

| Category | Passed | Total | Rate |
|---|---|---|---|
| primitives | 8 | 8 | 100.0% |
| containers | 3 | 3 | 100.0% |
| household | 4 | 4 | 100.0% |
| mechanical | 13 | 13 | 100.0% |
| assemblies | 5 | 5 | 100.0% |
| curves | 2 | 2 | 100.0% |
| incremental | 3 | 3 | 100.0% |
| correction | 2 | 2 | 100.0% |
| printing | 4 | 4 | 100.0% |
| interop | 4 | 4 | 100.0% |
| integration | 2 | 2 | 100.0% |

## Notes

- Expectations are analytic/structural values declared in tasks.ts, not outputs of the engine under test.
- Export checks include an independent file parse and a fresh-kernel re-import.
- Pass@1 is the base script; editPass is reported separately for incremental tasks.