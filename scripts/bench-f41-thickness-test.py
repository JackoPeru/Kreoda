"""Independent FreeCAD STEP fixtures for F41 wall verification."""

import importlib.util
import tempfile
from pathlib import Path

import FreeCAD
import Part


spec = importlib.util.spec_from_file_location("bench_compare_step", Path(__file__).with_name("bench-compare-step.py"))
bench = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bench)
vector = FreeCAD.Vector


def shell(thickness):
    return Part.makeBox(60, 40, 30).cut(Part.makeBox(
        60 - 2 * thickness, 40 - 2 * thickness, 31 - thickness, vector(thickness, thickness, thickness)
    ))


def bracket(thickness):
    return Part.makeBox(60, 40, thickness).fuse(
        Part.makeBox(thickness, 40, 30, vector(60 - thickness, 0, 0))
    ).removeSplitter()


checks = [{"kind": "bbox", "value": [60, 40, 30], "tol": 0.5}, {"kind": "thickness", "value": 3, "tol": 0.3}]
assertions = {"source": ["valid(b)", "thickness(b) >= 2.8"]}
fixtures = (
    ("shell", shell(3), "pass", "pass"),
    ("translated mirrored bracket", bracket(3).translated(vector(-31.25, 44.1, 19.5)), "pass", "pass"),
    ("under source minimum", shell(2.75), "pass", "fail"),
    ("thin bracket", bracket(1), "fail", "fail"),
    ("thick bracket", bracket(4), "fail", "pass"),
    ("extra rib", shell(3).fuse(Part.makeBox(0.5, 1.1, 4.2, vector(8.13, 7.6, 2.8))), "unverified", "unverified"),
)

with tempfile.TemporaryDirectory(prefix="kreoda-f41-") as temp_dir:
    for index, (name, shape, wall, minimum) in enumerate(fixtures):
        path = Path(temp_dir, f"fixture-{index}.step")
        assert shape.isValid() and len(shape.Solids) == 1, name
        shape.exportStep(str(path))
        report = bench.verify(str(path), "F41-printbracket", checks, assertions)
        assert report["checks"][2]["status"] == wall, (name, report)
        assert report["assertions"][1]["status"] == minimum, (name, report)

    path = Path(temp_dir, "fixture-0.step")
    control = bench.verify(str(path), "C09-enclosure", checks, {})
    assert control["checks"][2]["status"] == "pass" and "f41Walls" not in control["metrics"], control

print("PASS: F41 shell and L bracket measured, thin/thick walls rejected, unrecognized rib unverified, C09 unchanged")
