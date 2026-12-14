#!/usr/bin/env python
"""Self-contained M20 radial tooth-count regressions using FreeCAD B-Reps."""

import importlib.util
import math
import sys
import tempfile
from pathlib import Path

import FreeCAD
import Part


sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("bench_compare_step", Path(__file__).with_name("bench-compare-step.py"))
bench = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bench)


def check(report, kind):
    return next(row for row in report["checks"] if row["kind"] == kind)


def export_shape(shape, path):
    shape.exportStep(str(path))


def verify_shape(shape, task_id, checks):
    with tempfile.TemporaryDirectory(prefix="m20-tooth-count-") as directory:
        path = Path(directory) / "fixture.step"
        export_shape(shape, path)
        return bench.verify(str(path), task_id, checks, {})


def annulus(outer_wire, center=(0.0, 0.0)):
    solid = Part.Face(outer_wire).extrude(FreeCAD.Vector(0, 0, 10))
    return solid.cut(Part.makeCylinder(4, 12, FreeCAD.Vector(center[0], center[1], -1)))


def polygonal_ring(irregular=False):
    points = []
    for index in range(24):
        theta = 2 * math.pi * index / 24
        if irregular:
            theta += 0.003 if index % 2 == 0 else -0.003
        points.append(FreeCAD.Vector(26 * math.cos(theta), 26 * math.sin(theta), 0))
    return annulus(Part.makePolygon(points + [points[0]]))


def toothed_solid(teeth, angle=0.0, center=(0.0, 0.0)):
    profile = (24.0, 24.0, 24.5, 26.0, 26.0, 26.0, 24.5, 24.0)
    points = []
    for tooth in range(teeth):
        for sample, radius in enumerate(profile):
            theta = angle + 2 * math.pi * (tooth + sample / len(profile)) / teeth
            points.append(FreeCAD.Vector(center[0] + radius * math.cos(theta),
                                         center[1] + radius * math.sin(theta), 0))
    return annulus(Part.makePolygon(points + [points[0]]), center)


ring_shape = Part.makeCylinder(26, 10).cut(Part.makeCylinder(4, 12, FreeCAD.Vector(0, 0, -1)))
m20_checks = [{"kind": "bbox", "value": [52, 52, 10], "tol": 0.5},
              {"kind": "holeDiameter", "value": 8, "tol": 0.1}]
ring = verify_shape(ring_shape, "M20-gear", m20_checks)
assert [row["kind"] for row in ring["checks"][:2]] == ["geometry", "toothCount"]
assert check(ring, "geometry")["status"] == check(ring, "bbox")["status"] == "pass"
assert check(ring, "holeDiameter")["status"] == "pass"
assert check(ring, "toothCount")["status"] == "fail"
assert check(ring, "toothCount")["actual"]["toothCount"] == 0

for shape in (polygonal_ring(), polygonal_ring(irregular=True)):
    profile = bench.measure_m20_tooth_count(Part, FreeCAD.Vector, shape)
    assert profile["status"] == "unverified"
    assert "constant-radius polygonal" in profile["reason"]

wrong = bench.measure_m20_tooth_count(Part, FreeCAD.Vector, toothed_solid(23, 0.217, (-5.75, 8.2)))
assert wrong["status"] == "fail" and wrong["toothCount"] == 23
rotated = bench.measure_m20_tooth_count(Part, FreeCAD.Vector, toothed_solid(24, 0.371, (13, -7)))
assert rotated["status"] == "pass" and rotated["toothCount"] == 24

p05_shape = Part.makeBox(60, 40, 20).cut(Part.makeCylinder(4, 22, FreeCAD.Vector(30, 20, -1)))
p05 = verify_shape(p05_shape, "P05-hole", [{"kind": "bbox", "value": [60, 40, 20], "tol": 0.5},
                                            {"kind": "holeDiameter", "value": 8, "tol": 0.1}])
assert check(p05, "bbox")["status"] == check(p05, "holeDiameter")["status"] == "pass"
assert not any(row["kind"] == "toothCount" for row in p05["checks"])

print("PASS: annular cylinder fails; regular and irregular 24-gons stay unverified; 23/24 transformed profiles count; P05 stays out of scope")
