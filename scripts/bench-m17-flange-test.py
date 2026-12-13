"""Exercise the M17 STEP verifier through its normal FreeCAD Python CLI."""

import hashlib
import json
import math
import subprocess
import sys
import tempfile
from pathlib import Path

import FreeCAD
import Part


VERIFIER = Path(__file__).with_name("bench-compare-step.py")
M17_CHECKS = [{"kind": "bbox", "value": [90, 90, 10], "tol": 0.5}, {"kind": "holeCount", "value": 5}]
M17_ASSERTIONS = {"source": ["valid(b)", "hole_count(b) == 5"]}
P05_CHECKS = [{"kind": "volume", "value": 48000 - math.pi * 16 * 20, "tol": 2},
              {"kind": "holeDiameter", "value": 8, "tol": 0.01}]
P05_ASSERTIONS = {
    "source": ["valid(b)", "diameter(holes(d=8)) == 8", "near(volume(b), 46994.69, 1)"],
}


def flange(phase=math.radians(17), origin=(123.4, -73.2, 41.5), pcd_radius=35,
           bolt_diameter=6, blind=False):
    x, y, z = origin
    shape = Part.makeCylinder(45, 10, FreeCAD.Vector(x, y, z))
    shape = shape.cut(Part.makeCylinder(15, 12, FreeCAD.Vector(x, y, z - 1)))
    for index in range(4):
        angle = phase + index * math.pi / 2
        cx, cy = x + pcd_radius * math.cos(angle), y + pcd_radius * math.sin(angle)
        start, depth = (z + 1, 9) if blind and index == 0 else (z - 1, 12)
        shape = shape.cut(Part.makeCylinder(bolt_diameter / 2, depth, FreeCAD.Vector(cx, cy, start)))
    return shape


def run_cli(step, task_id, checks, assertions, expected):
    command = [sys.executable, str(VERIFIER), str(step), "--task-id", task_id,
               "--checks-json", json.dumps(checks), "--assertions-json", json.dumps(assertions)]
    run = subprocess.run(command, cwd=VERIFIER.parent.parent, capture_output=True, text=True)
    assert run.returncode == 0, (command, run.stdout, run.stderr)
    result = json.loads(run.stdout)
    assert result["status"] == expected, (step.name, expected, result)
    return result


def export(shape, path):
    assert len(shape.Solids) == 1 and shape.isValid(), (len(shape.Solids), shape.isValid())
    shape.exportStep(str(path))
    return path


with tempfile.TemporaryDirectory(prefix="kreoda-m17-") as temporary:
    directory = Path(temporary)
    fixtures = (
        ("translated non-cardinal positive", flange(), "pass"),
        ("wrong bolt circle", flange(pcd_radius=35.25), "fail"),
        ("blind bolt hole", flange(blind=True), "fail"),
        ("wrong bolt diameter", flange(bolt_diameter=5.5), "fail"),
    )
    for index, (label, shape, expected) in enumerate(fixtures):
        step = export(shape, directory / f"m17-{index}.step")
        step_sha256 = hashlib.sha256(step.read_bytes()).hexdigest()
        result = run_cli(step, "M17-flange", M17_CHECKS, M17_ASSERTIONS, expected)
        hole_check, source_assertion = result["checks"][2], result["assertions"][1]
        assert hole_check["status"] == source_assertion["status"] == expected, (label, hole_check, source_assertion)
        profile = result["metrics"].get("m17FlangeProfile", {})
        bores = result["metrics"].get("plateBores", {}).get("bores", [])
        print(f"M17 {label}: {result['status']}; sha256={step_sha256}; holeCount={hole_check['status']}; source={source_assertion['status']}; "
              f"datum={profile.get('datumMm')}; centreOffsets={[hole['offsetMm'] for hole in profile.get('interiorLoops', [])]}; "
              f"boltRadii={[round(hole['radiusFromDatumMm'], 3) for hole in profile.get('interiorLoops', []) if hole['expectedDiameterMm'] == 6]}; "
              f"diameters={[bore['equivalentDiametersMm'] for bore in bores]}; "
              f"through={[round(bore['throughProbeOverlapMm3'], 8) for bore in bores]}")

    compound = Part.makeCompound([flange(), Part.makeBox(1, 1, 1, FreeCAD.Vector(122.9, -73.7, 46))])
    compound.exportStep(str(directory / "m17-compound.step"))
    result = run_cli(directory / "m17-compound.step", "M17-flange", M17_CHECKS, M17_ASSERTIONS, "unverified")
    assert result["checks"][2]["status"] == result["assertions"][1]["status"] == "unverified", result
    print(f"M17 multiple solids: {result['status']}; source hole_count=unverified")

    plate = Part.makeBox(60, 40, 20).cut(Part.makeCylinder(4, 22, FreeCAD.Vector(30, 20, -1)))
    control = run_cli(export(plate, directory / "p05.step"), "P05-hole", P05_CHECKS, P05_ASSERTIONS, "pass")
    assert all(row["status"] == "pass" for row in control["checks"] + control["assertions"]), control
    print(f"P05 control: {control['status']}; checks={len(control['checks'])}; sourceAssertions={len(control['assertions'])}")
