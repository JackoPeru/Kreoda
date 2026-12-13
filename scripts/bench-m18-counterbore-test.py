"""Run with FreeCAD's Python to check the M18 STEP verifier."""

import runpy
import tempfile
from pathlib import Path

import FreeCAD
import Part


verify = runpy.run_path(str(Path(__file__).with_name("bench-compare-step.py")))["verify"]
vector = FreeCAD.Vector
checks = [{"kind": "bbox", "value": [60, 40, 20], "tol": 0.5}, {"kind": "holeCount", "value": 2}]
assertions = {"source": ["valid(b)", "hole_count(b) == 2"]}


def plate(entry="top", depth=6, floor=0):
    shape = Part.makeBox(60, 40, 20)
    bore = Part.makeCylinder(2.5, 21 - floor, vector(26, 22, floor))
    shape = shape.cut(bore)
    if depth:
        z = 20 - depth if entry == "top" else -1
        shape = shape.cut(Part.makeCylinder(5, depth + 1, vector(26, 22, z)))
    return shape


with tempfile.TemporaryDirectory(prefix="kreoda-m18-") as directory:
    file = str(Path(directory) / "fixture.step")
    fixtures = (
        ("offset top", plate(), "pass"),
        ("offset bottom", plate(entry="bottom"), "pass"),
        ("wrong depth", plate(depth=4), "fail"),
        ("single through hole", plate(depth=0), "fail"),
        ("blind floor", plate(floor=1), "fail"),
        ("two distinct bores", plate().cut(Part.makeCylinder(2, 20, vector(40, 20, 0))), "fail"),
    )
    for label, shape, expected in fixtures:
        shape.exportStep(file)
        result = verify(file, "M18-counterbore", checks, assertions)
        assert result["status"] == expected, (label, result["status"])
        assert result["checks"][2]["status"] == expected, (label, result["checks"][2])
        assert result["assertions"][1]["status"] == expected, (label, result["assertions"][1])
        print(f"M18 {label}: {expected}")
