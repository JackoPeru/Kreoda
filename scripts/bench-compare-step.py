#!/usr/bin/env python
"""Independent FreeCAD checks for a harness-produced STEP artifact."""

import argparse
import json
import math
import re
from xml.etree import ElementTree
from zipfile import ZipFile

from bench_step_assembly import measure_assembly


# STEP preserves surfaces but has no common feature history. These fixtures
# specify an upright, open shell, so wall and base sections can be compared.
RECTANGULAR_SHELLS = {"C09-enclosure", "C10-tray", "I37-wall-edit", "X49-enclosure"}
ROUND_SHELLS = {"C11-cup", "C15-planter"}
PLATES = {
    "P01-box": (100, 50, 20, []),
    "P05-hole": (60, 40, 20, [(0, 0, 8)]),
    "P06-fourholes": (100, 60, 20, [(x, y, 4) for x in (-40, 40) for y in (-20, 20)]),
    "P47-grid": (80, 80, 5, [(x, y, 6) for x in (-20, 0, 20) for y in (-20, 0, 20)]),
    "P48-fancover": (120, 120, 5, [(0, 0, 100)] + [(x, y, 4) for x in (-55, 55) for y in (-55, 55)]),
}
# Centered through-bores share section checks without plate-overlap fixtures.
CENTERED_BORE_FIXTURES = {"M16-bushing": 12, "M20-gear": 8}
M20_TOOTH_COUNT = 24
M20_TOOTH_SECTIONS = (0.25, 0.50, 0.75)
M20_RADIAL_THRESHOLDS = (0.35, 0.50, 0.65)
M20_RADIAL_SAMPLE_SPACING_MM = 0.1
M20_SMOOTH_CONTOUR_TOLERANCE_MM = 1e-4
COUNTERBORE_PROFILE = {"throughDiameterMm": 5.0, "counterboreDiameterMm": 10.0, "depthMm": 6.0}


def measure_counterbore(part, vector, solid):
    """Check the M18 stepped bore using Z sections and material overlap."""
    box = solid.BoundBox
    height = box.ZLength
    depth = COUNTERBORE_PROFILE["depthMm"]
    tol = 0.1
    if height <= 2 * (depth + tol):
        raise ValueError("unsupported plate thickness for M18")
    through = COUNTERBORE_PROFILE["throughDiameterMm"]
    wide = COUNTERBORE_PROFILE["counterboreDiameterMm"]
    basis = "Equivalent-area diameters of closed FreeCAD STEP sections, depth bracketing and full-height material probes."
    measured = {"status": "fail", "expectedProfile": COUNTERBORE_PROFILE, "toleranceMm": tol, "basis": basis}

    def section(z):
        loops = solid.slice(vector(0, 0, 1), z)
        if not loops or any(not loop.isClosed() for loop in loops):
            raise ValueError("unsupported or open Z section")
        faces = sorted((part.Face(loop) for loop in loops), key=lambda face: face.Area, reverse=True)
        sample = {"zMm": z, "interiorLoopCount": len(faces) - 1}
        if len(faces) == 2:
            inner = faces[1]
            sample.update({"equivalentDiameterMm": 2 * math.sqrt(inner.Area / math.pi),
                           "centreMm": [inner.CenterOfMass.x, inner.CenterOfMass.y]})
        return sample

    lower = section(box.ZMin + 0.25)
    middle = section(box.Center.z)
    upper = section(box.ZMax - 0.25)
    measured["initialSections"] = [lower, middle, upper]
    if any(sample["interiorLoopCount"] != 1 for sample in measured["initialSections"]):
        return {**measured, "reason": "A face or mid-thickness section lacks a single interior bore loop."}
    from_lower = abs(lower["equivalentDiameterMm"] - wide) <= tol
    entry, exit_section = (lower, upper) if from_lower else (upper, lower)
    if (abs(entry["equivalentDiameterMm"] - wide) > tol
        or any(abs(sample["equivalentDiameterMm"] - through) > tol for sample in (exit_section, middle))):
        return {**measured, "reason": "End and mid-thickness sections do not show the required 10 mm and 5 mm stages."}
    measured["entrySide"] = "ZMin" if from_lower else "ZMax"
    center_x, center_y = middle["centreMm"]

    def from_entry(offset):
        return box.ZMin + offset if from_lower else box.ZMax - offset

    samples = []
    for offset in (0.25, depth / 2, depth - 0.25, depth + 0.25, height / 2, height - 0.25):
        sample = section(from_entry(offset))
        target = wide if offset < depth else through
        sample["distanceFromEntryMm"] = offset
        sample["withinTolerance"] = (sample["interiorLoopCount"] == 1
            and abs(sample["equivalentDiameterMm"] - target) <= tol
            and math.hypot(sample["centreMm"][0] - center_x, sample["centreMm"][1] - center_y) <= tol)
        samples.append(sample)
    measured["profileSections"] = samples

    low, high = 0.25, height / 2
    while high - low > 0.01:
        trial = (low + high) / 2
        sample = section(from_entry(trial))
        if sample["interiorLoopCount"] != 1:
            return {**measured, "reason": "The depth transition lacks a single interior bore loop."}
        if sample["equivalentDiameterMm"] > (wide + through) / 2:
            low = trial
        else:
            high = trial
    measured["depthBracketMm"] = [low, high]

    def cylinder(radius, start, end):
        z = min(from_entry(start), from_entry(end))
        return part.makeCylinder(radius, end - start, vector(center_x, center_y, z))

    def annulus(start, end):
        return cylinder(wide / 2 - tol, start, end).cut(cylinder(through / 2 + tol, start, end))

    through_probe = cylinder(through / 2 - tol, -1, height + 1)
    wide_clearance = annulus(0.05, depth - tol)
    narrow_material = annulus(depth + tol, height - 0.05)
    volume_tol = 0.001
    measured["probeVolumeToleranceMm3"] = volume_tol
    measured["probeErrorsMm3"] = {
        "throughOverlap": abs(solid.common(through_probe).Volume),
        "wideStageOverlap": abs(solid.common(wide_clearance).Volume),
        "narrowStageMaterialMissing": abs(narrow_material.Volume - solid.common(narrow_material).Volume),
    }
    if (all(sample["withinTolerance"] for sample in samples) and low <= depth + tol and high >= depth - tol
        and all(value <= volume_tol for value in measured["probeErrorsMm3"].values())):
        measured["status"] = "pass"
    return measured


def counterbore_check(index, expected, measurement):
    if number(expected) != 2:
        return check_row(f"holeCount:{index}", "holeCount", "unverified", expected,
                         reason="The M18 verifier measures the two axial stages of a single bore.")
    return check_row(f"holeCount:{index}", "holeCount", measurement["status"], expected, measurement,
                     basis=measurement.get("basis"), reason=measurement.get("reason"))


def compare_reference(part, vector, shape, task_id):
    """Measure overlap with analytic fixtures derived from the shared prompts."""
    origin = shape.BoundBox.Center
    if task_id in PLATES:
        width, depth, height, holes = PLATES[task_id]
        base = origin + vector(-width / 2, -depth / 2, -height / 2)
        reference = part.makeBox(width, depth, height, base)
        if holes:
            cutters = [part.makeCylinder(diameter / 2, height + 2, origin + vector(x, y, -height / 2 - 1))
                       for x, y, diameter in holes]
            reference = reference.cut(cutters)
    elif task_id == "P02-cylinder":
        reference = part.makeCylinder(10, 40, origin + vector(0, 0, -20))
    elif task_id == "P03-sphere":
        reference = part.makeSphere(15, origin)
    elif task_id == "P04-lprofile":
        profile = [(0, 0), (40, 0), (40, 10), (10, 10), (10, 30), (0, 30), (0, 0)]
        wire = part.makePolygon([origin + vector(x - 20, y - 15, -5) for x, y in profile])
        reference = part.Face(wire).extrude(vector(0, 0, 10))
    else:
        return None

    measurement = {"basis": "Analytic FreeCAD solid from shared dimensions; bounding-box centre aligned, no rotation."}
    try:
        if not reference.isValid() or len(reference.Solids) != 1:
            raise ValueError("invalid reference")
        overlap = number(shape.common(reference).Volume)
        reference_volume = number(reference.Volume)
        actual_volume = number(shape.Volume)
        union = reference_volume + actual_volume - overlap
        symmetric_difference = union - overlap
        if union <= 0 or symmetric_difference < -1e-5 or overlap < 0:
            raise ValueError("inconsistent overlap")
        measurement.update({
            "status": "measured",
            "referenceVolumeMm3": reference_volume,
            "intersectionVolumeMm3": overlap,
            "unionVolumeMm3": union,
            "symmetricDifferenceMm3": max(0, symmetric_difference),
            "volumeIoU": min(1, overlap / union),
        })
    except Exception as error:
        measurement.update({"status": "unverified", "reason": f"FreeCAD overlap calculation failed ({type(error).__name__})."})
    return measurement


def measure_m17_flange(part, vector, solid):
    box = solid.BoundBox
    loops = solid.slice(vector(0, 0, 1), box.Center.z)
    if not loops or any(not loop.isClosed() for loop in loops):
        return {"status": "unverified", "reason": "The mid-Z section is missing or not closed."}
    try:
        faces = sorted((part.Face(loop) for loop in loops), key=lambda face: face.Area, reverse=True)
    except Exception as error:
        return {"status": "unverified", "reason": f"FreeCAD mid-Z face construction failed ({type(error).__name__})."}
    if not faces or any(face.Area <= 0 for face in faces):
        return {"status": "unverified", "reason": "The mid-Z section has no usable closed faces."}

    datum = (faces[0].CenterOfMass.x, faces[0].CenterOfMass.y)
    holes = []
    for face in faces[1:]:
        x, y = face.CenterOfMass.x - datum[0], face.CenterOfMass.y - datum[1]
        radius = math.hypot(x, y)
        holes.append({"offsetMm": [x, y], "radiusFromDatumMm": radius,
                      "equivalentDiameterMm": 2 * math.sqrt(face.Area / math.pi),
                      "expectedDiameterMm": 30 if radius <= 0.1 else 6})
    centres = [hole for hole in holes if hole["radiusFromDatumMm"] <= 0.1]
    bolts = [hole for hole in holes if hole["radiusFromDatumMm"] > 0.1]
    valid_pattern = (len(holes) == 5 and len(centres) == 1 and len(bolts) == 4
                     and all(abs(hole["radiusFromDatumMm"] - 35) <= 0.1 for hole in bolts))
    return {
        "status": "pass" if valid_pattern else "fail",
        "basis": "Closed mid-Z section; largest outer-loop face centroid is XY datum; inner-loop centres and radii measured from it.",
        "toleranceMm": 0.1,
        "midZMm": box.Center.z,
        "datumMm": list(datum),
        "sectionLoopCount": len(loops),
        "interiorLoopCount": len(holes),
        "centreCount": len(centres),
        "boltCount": len(bolts),
        "interiorLoops": holes,
        **({} if valid_pattern else {"reason": "Mid-Z section must contain one centre within 0.1 mm and four other centres at radius 35 ±0.1 mm."}),
    }


def measure_plate_bores(part, vector, solid, holes, datum=None):
    box = solid.BoundBox
    origin_x, origin_y = datum if datum is not None else (box.Center.x, box.Center.y)
    counts = []
    probes = []
    samples = [[] for _ in holes]
    for level in (0.25, 0.50, 0.75):
        loops = solid.slice(vector(0, 0, 1), box.ZMin + box.ZLength * level)
        if not loops or any(not loop.isClosed() for loop in loops):
            return None
        faces = sorted((part.Face(loop) for loop in loops), key=lambda face: face.Area, reverse=True)
        inner = faces[1:]
        counts.append(len(inner))
        for index, (x, y, _) in enumerate(holes):
            nearby = [face for face in inner if math.hypot(
                face.CenterOfMass.x - origin_x - x, face.CenterOfMass.y - origin_y - y
            ) <= 0.1]
            diameter = 2 * math.sqrt(nearby[0].Area / math.pi) if len(nearby) == 1 else None
            samples[index].append(diameter)
    for x, y, diameter in holes:
        base = vector(origin_x + x, origin_y + y, box.ZMin - 1)
        gauge = part.makeCylinder(diameter / 2 - 0.1, box.ZLength + 2, base)
        probes.append(solid.common(gauge).Volume)
    return {
        "datumMm": [origin_x, origin_y],
        "sectionHoleCounts": counts,
        "bores": [{"offsetMm": [x, y], "expectedDiameterMm": diameter,
                   "equivalentDiametersMm": sample, "throughProbeOverlapMm3": probe}
                  for (x, y, diameter), sample, probe in zip(holes, samples, probes)],
    }


def constant_radius_polygonal_contour(wire, center):
    edges = list(wire.Edges)
    if len(edges) < 12 or any(type(edge.Curve).__name__ != "Line" for edge in edges):
        return False
    radii = [math.hypot(vertex.Point.x - center[0], vertex.Point.y - center[1])
             for edge in edges for vertex in edge.Vertexes]
    return bool(radii) and max(radii) - min(radii) <= max(1e-4, max(radii) * 1e-5)


def measure_m20_tooth_count(part, vector, solid):
    basis = ("Outer-loop area centroid; closed FreeCAD Z sections at 25%, 50%, and 75%; "
             "wire.discretize(Distance=0.1 mm); cyclic low-to-high radial crossings at normalized "
             "thresholds 0.35, 0.50, and 0.65. Counts radial peaks only; module, flank, pressure angle, "
             "and full gear profile are not established.")
    sections = []

    def unverified(reason):
        return {"status": "unverified", "expectedToothCount": M20_TOOTH_COUNT,
                "sectionMeasurements": sections, "reason": reason, "basis": basis}

    try:
        box = solid.BoundBox
        if box.ZLength <= 0:
            return unverified("The STEP solid has no usable Z interval for interior sections.")
        for fraction in M20_TOOTH_SECTIONS:
            z = box.ZMin + box.ZLength * fraction
            loops = solid.slice(vector(0, 0, 1), z)
            if not loops or any(not loop.isClosed() for loop in loops):
                sections.append({"zMm": z, "sectionLoopCount": len(loops or [])})
                return unverified("An interior Z section is missing or not closed.")
            if len(loops) != 2:
                sections.append({"zMm": z, "sectionLoopCount": len(loops)})
                return unverified("Each M20 section must resolve to one outer contour and one contained bore loop.")
            loop_faces = sorted(((loop, part.Face(loop)) for loop in loops),
                                key=lambda item: item[1].Area, reverse=True)
            outer_wire, outer_face = loop_faces[0]
            inner_face = loop_faces[1][1]
            center = (outer_face.CenterOfMass.x, outer_face.CenterOfMass.y)
            if (outer_face.Area <= inner_face.Area
                    or not outer_face.isInside(inner_face.CenterOfMass, 1e-6, True)):
                sections.append({"zMm": z, "sectionLoopCount": len(loops), "outerLoopAreaMm2": outer_face.Area,
                                 "innerLoopAreaMm2": inner_face.Area, "outerCentroidMm": list(center)})
                return unverified("Section loops do not establish one outside contour containing one bore loop.")
            points = list(outer_wire.discretize(Distance=M20_RADIAL_SAMPLE_SPACING_MM))
            if len(points) > 1 and (points[0] - points[-1]).Length <= 1e-8:
                points.pop()
            if len(points) < 128:
                sections.append({"zMm": z, "sampleCount": len(points), "outerLoopEdgeCount": len(outer_wire.Edges)})
                return unverified("Outer contour has too few arc-length samples to resolve tooth peaks.")
            radii = [math.hypot(point.x - center[0], point.y - center[1]) for point in points]
            low, high = min(radii), max(radii)
            span = high - low
            threshold_counts = {
                str(threshold): sum(1 for index, value in enumerate(radii)
                    if value < low + span * threshold <= radii[(index + 1) % len(radii)])
                for threshold in M20_RADIAL_THRESHOLDS
            }
            sample = {"zMm": z, "outerCentroidMm": list(center), "outerLoopAreaMm2": outer_face.Area,
                      "outerLoopEdgeCount": len(outer_wire.Edges), "sampleCount": len(points),
                      "radialRangeMm": span, "thresholdCrossings": threshold_counts}
            if span <= M20_SMOOTH_CONTOUR_TOLERANCE_MM:
                if all(type(edge.Curve).__name__ == "Circle" for edge in outer_wire.Edges):
                    sample.update({"classification": "smooth circular contour",
                                   "thresholdCrossings": {str(t): 0 for t in M20_RADIAL_THRESHOLDS},
                                   "radialPeakCount": 0})
                    sections.append(sample)
                    continue
                sections.append(sample)
                return unverified("Radial contour range is below the resolution needed to distinguish teeth from numerical noise.")
            if constant_radius_polygonal_contour(outer_wire, center):
                sample["classification"] = "constant-radius polygonal faceting"
                sections.append(sample)
                return unverified("A constant-radius polygonal outer contour can produce 24 crossings without establishing gear teeth.")
            counts = set(threshold_counts.values())
            if len(counts) != 1:
                sample["classification"] = "threshold disagreement"
                sections.append(sample)
                return unverified("Radial crossing counts disagree across thresholds.")
            sample.update({"classification": "radial contour", "radialPeakCount": counts.pop()})
            sections.append(sample)
    except Exception as error:
        return unverified(f"FreeCAD section measurement failed ({type(error).__name__}).")

    counts = {section["radialPeakCount"] for section in sections}
    if len(counts) != 1:
        return unverified("Radial peak counts disagree across interior Z sections.")
    count = counts.pop()
    return {"status": "pass" if count == M20_TOOTH_COUNT else "fail", "expectedToothCount": M20_TOOTH_COUNT,
            "toothCount": count, "sectionMeasurements": sections,
            **({} if count == M20_TOOTH_COUNT else {"reason": f"Measured {count} stable radial peaks; expected {M20_TOOTH_COUNT}."}),
            "basis": basis}


def m20_tooth_count_check(measurement):
    if measurement is None:
        measurement = {"status": "unverified", "reason": "M20 tooth-count measurement was unavailable."}
    return check_row("toothCount", "toothCount", measurement["status"], M20_TOOTH_COUNT, measurement,
                     reason=measurement.get("reason"), basis=measurement.get("basis"))


def plate_bore_check(kind, index, expected, tolerance, measurement):
    name = f"{kind}:{index}"
    if measurement is None or number(expected) is None:
        return check_row(name, kind, "unverified", expected, reason="This fixture has no independent through-bore section measurement.")
    bores = measurement["bores"]
    tolerance = 0.1 if tolerance is None else tolerance
    consistent_count = all(count == len(bores) for count in measurement["sectionHoleCounts"])
    fits = all(bore["throughProbeOverlapMm3"] <= 1e-6 and all(
        diameter is not None and abs(diameter - bore["expectedDiameterMm"]) <= tolerance
        for diameter in bore["equivalentDiametersMm"]
    ) for bore in bores)
    expected_pattern = len(bores) == expected if kind == "holeCount" else any(
        abs(bore["expectedDiameterMm"] - expected) <= tolerance for bore in bores
    )
    return check_row(name, kind, "pass" if consistent_count and fits and expected_pattern else "fail",
                     expected, measurement, diameterToleranceMm=tolerance, centreToleranceMm=0.1,
                     basis="FreeCAD section loop areas and full-height clearance probes at the requested centres.")


def m17_flange_check(index, expected, tolerance, metrics):
    profile = metrics.get("m17FlangeProfile")
    if profile is None or profile["status"] == "unverified":
        return check_row(f"holeCount:{index}", "holeCount", "unverified", expected,
                         actual=profile, reason=(profile or {}).get("reason", "M17 flange profile was not measured."))
    bores = plate_bore_check("holeCount", index, expected, tolerance, metrics.get("plateBores"))
    status = ("fail" if profile["status"] == "fail" or bores["status"] == "fail" else
              "pass" if profile["status"] == "pass" and bores["status"] == "pass" else "unverified")
    return check_row(f"holeCount:{index}", "holeCount", status, expected,
                     {"profile": profile, "plateBores": metrics.get("plateBores")},
                     profile.get("reason") or bores.get("reason"),
                     basis="Mid-Z flange pattern plus FreeCAD section diameters, centres, and full-height circular-clearance probes.")


def shell_sections(part, vector, solid, rectangular):
    box = solid.BoundBox
    bounds = [(box.XMin, box.XMax), (box.YMin, box.YMax), (box.ZMin, box.ZMax)]
    spans = [high - low for low, high in bounds]
    samples = []

    def measure(fractions, axis, name):
        begin = [low + span * fraction for (low, _), span, fraction in zip(bounds, spans, fractions)]
        end = begin.copy()
        begin[axis], end[axis] = bounds[axis][0] - 1, bounds[axis][1] + 1
        cut = solid.common(part.makeLine(vector(*begin), vector(*end)))
        # Refine same-domain faces before intersecting, but merge adjacent
        # collinear intervals here as well for faceted STEP exports.
        index = ("x", "y", "z")[axis]
        intervals = sorted(
            sorted(getattr(vertex.Point, index) - bounds[axis][0] for vertex in edge.Vertexes)
            for edge in cut.Edges if edge.Length > 1e-6
        )
        merged = []
        for low, high in intervals:
            if merged and low <= merged[-1][1] + 1e-5:
                merged[-1][1] = max(high, merged[-1][1])
            else:
                merged.append([low, high])
        samples.append({"section": name, "materialMm": merged, "spanMm": spans[axis]})

    lanes = (0.25, 0.5, 0.75) if rectangular else (0.5,)
    for height in (0.30, 0.60, 0.85):
        for lane in lanes:
            measure((0.5, lane, height), 0, f"x:y={lane}:z={height}")
            measure((lane, 0.5, height), 1, f"y:x={lane}:z={height}")
    for x, y in ((0.5, 0.5), (0.35, 0.65), (0.65, 0.35)):
        measure((x, y, 0.5), 2, f"z:x={x}:y={y}")
    return samples


def shell_check(index, expected, tolerance, sections):
    name = f"thickness:{index}"
    expected = number(expected)
    if sections is None or expected is None:
        return check_row(name, "thickness", "unverified", expected, reason="This fixture has no independent open-shell section measurement.")
    tolerance = 0.2 if tolerance is None else tolerance
    edges = [0.0, expected]
    for section in sections:
        span = section["spanMm"]
        target = [edges] if section["section"].startswith("z:") else [edges, [span - expected, span]]
        actual = section["materialMm"]
        section["withinTolerance"] = len(actual) == len(target) and all(
            abs(a - e) <= tolerance for interval, expected_interval in zip(actual, target)
            for a, e in zip(interval, expected_interval)
        )
    status = "pass" if all(section["withinTolerance"] for section in sections) else "fail"
    return check_row(name, "thickness", status, expected, sections, toleranceMm=tolerance,
                     basis="FreeCAD solid/line intersections at fixture-defined wall and floor sections.")


def measure_f41_walls(part, vector, solid):
    solid = solid.removeSplitter()
    box = solid.BoundBox
    bounds = [(box.XMin, box.XMax), (box.YMin, box.YMax), (box.ZMin, box.ZMax)]
    cuts = [[], [], []]
    plane_tol = 1e-6
    for face in solid.Faces:
        face_box = face.BoundBox
        spans = (face_box.XLength, face_box.YLength, face_box.ZLength)
        axes = [i for i, span in enumerate(spans) if span <= plane_tol]
        if type(face.Surface).__name__ != "Plane" or len(axes) != 1:
            return {"reason": "Wall measurement requires axis-aligned planar faces."}
        axis = axes[0]
        value = (face_box.Center.x, face_box.Center.y, face_box.Center.z)[axis]
        low, high = bounds[axis]
        if low + plane_tol < value < high - plane_tol and all(abs(value - cut) > plane_tol for cut in cuts[axis]):
            cuts[axis].append(value)
    for positions in cuts:
        positions.sort()

    def block(limits):
        return part.makeBox(*(high - low for low, high in limits), vector(*(low for low, _ in limits)))

    def matches(reference):
        difference = abs(solid.Volume + reference.Volume - 2 * solid.common(reference).Volume)
        return difference <= max(1e-6, solid.Volume * 1e-9)

    counts = sorted(len(positions) for positions in cuts)
    if counts == [1, 2, 2]:
        floor = next(i for i, positions in enumerate(cuts) if len(positions) == 1)
        inner = [tuple(positions) for positions in cuts]
        walls = [thickness for i, (low, high) in enumerate(bounds) if i != floor
                 for thickness in (inner[i][0] - low, high - inner[i][1])]
        low, high = bounds[floor]
        cut = cuts[floor][0]
        outer = block(bounds)
        for void, thickness in (((cut, high + 1), cut - low), ((low - 1, cut), high - cut)):
            inner[floor] = void
            if matches(outer.cut(block(inner))):
                return {"form": "open rectangular shell", "thicknessesMm": [*walls, thickness]}
    elif counts == [0, 1, 1]:
        plates = []
        for axis, positions in enumerate(cuts):
            if positions:
                low, high = bounds[axis]
                cut = positions[0]
                options = []
                for interval in ((low, cut), (cut, high)):
                    limits = bounds.copy()
                    limits[axis] = interval
                    options.append((block(limits), interval[1] - interval[0]))
                plates.append(options)
        for first, a in plates[0]:
            for second, b in plates[1]:
                if matches(first.fuse(second)):
                    return {"form": "orthogonal L bracket", "thicknessesMm": [a, b]}
    return {"reason": "The STEP solid could not be matched to a rectangular shell or an orthogonal L bracket."}


def number(value):
    try:
        value = float(value)
        return value if math.isfinite(value) else None
    except (TypeError, ValueError):
        return None


def check_row(name, kind, status, expected=None, actual=None, reason=None, **extra):
    row = {"name": name, "kind": kind, "status": status}
    if expected is not None:
        row["expected"] = expected
    if actual is not None:
        row["actual"] = actual
    if reason:
        row["reason"] = reason
    row.update(extra)
    return row


def verify_check(check, index, metrics):
    kind = check.get("kind")
    expected = check.get("value")
    tolerance = number(check.get("tol"))
    if kind == "bbox":
        actual = metrics["extentsMm"]
        tolerance = 0.5 if tolerance is None else tolerance
        usable = isinstance(expected, list) and len(expected) == 3 and all(number(v) is not None for v in expected) and all(number(v) is not None for v in actual)
        ok = usable and all(abs(a - float(e)) <= tolerance for a, e in zip(actual, expected))
        return check_row(f"{kind}:{index}", kind, "pass" if ok else "fail" if usable else "unverified", expected, actual, toleranceMm=tolerance)
    if kind in ("volume", "volumeRel"):
        actual = metrics["volumeMm3"]
        expected = number(expected)
        tolerance = (0.01 if kind == "volumeRel" else 0.5) if tolerance is None else tolerance
        error = abs(actual - expected) if expected is not None and actual is not None else None
        if kind == "volumeRel":
            error = error / abs(expected) if error is not None and expected else None
        ok = error is not None and error <= tolerance
        return check_row(f"{kind}:{index}", kind, "pass" if ok else "fail" if error is not None else "unverified", expected, actual, tolerance=tolerance, error=error)
    if kind == "valid":
        expected = True if expected is None else bool(expected)
        actual = metrics["valid"]
        return check_row(f"{kind}:{index}", kind, "pass" if actual == expected else "fail", expected, actual)
    if kind == "bodies":
        actual = metrics["bodyCount"]
        if actual is None:
            return check_row(f"{kind}:{index}", kind, "unverified", expected, reason=metrics.get("bodyCountReason", "FreeCAD could not count imported STEP parts"))
        ok = number(expected) is not None and actual == int(float(expected))
        return check_row(f"{kind}:{index}", kind, "pass" if ok else "fail", expected, actual, basis=metrics["bodyCountBasis"])
    if kind == "thickness":
        if "f41Walls" in metrics:
            profile = metrics["f41Walls"]
            thicknesses = profile.get("thicknessesMm")
            target = number(expected)
            if thicknesses is None or target is None:
                return check_row(f"thickness:{index}", kind, "unverified", expected, reason=profile.get("reason"))
            tolerance = 0.3 if tolerance is None else tolerance
            status = "pass" if all(abs(t - target) <= tolerance + 1e-6 for t in thicknesses) else "fail"
            return check_row(f"thickness:{index}", kind, status, target, profile, toleranceMm=tolerance,
                             basis="Measured wall planes of a solid verified against a reconstructed FreeCAD B-Rep.")
        return shell_check(index, expected, tolerance, metrics.get("shellSections"))
    if kind in ("holeCount", "holeDiameter"):
        if kind == "holeCount" and "counterboreProfile" in metrics:
            return counterbore_check(index, expected, metrics["counterboreProfile"])
        if kind == "holeCount" and "m17FlangeProfile" in metrics:
            return m17_flange_check(index, expected, tolerance, metrics)
        return plate_bore_check(kind, index, expected, tolerance, metrics.get("plateBores"))
    if kind in ("clearance", "noInterference"):
        assembly = metrics["assembly"]
        if kind == "noInterference":
            actual = assembly["noInterference"]
            status = "unverified" if actual is None else "pass" if actual else "fail"
            return check_row(f"{kind}:{index}", kind, status, True, actual, reason=assembly.get("reason"))
        actual = 0.0 if assembly["noInterference"] is False else assembly["minimumSurfaceDistanceMm"]
        expected = number(expected)
        tolerance = 0.05 if tolerance is None else tolerance
        usable = expected is not None and actual is not None and assembly["noInterference"] is not None
        status = "unverified" if not usable else "pass" if abs(actual - expected) <= tolerance else "fail"
        return check_row(f"{kind}:{index}", kind, status, expected, actual, reason=assembly.get("reason"), toleranceMm=tolerance)
    reasons = {
        "exportRoundTrip": "The harness STEP export does not prove the requested native-format round trip.",
    }
    return check_row(f"{kind or 'unknown'}:{index}", kind or "unknown", "unverified", expected, reason=reasons.get(kind, "No independent FreeCAD check is implemented for this requirement."))


def verify_assertion(expression, phase, index, metrics, applies_to_result=True):
    name = f"assertion:{phase}:{index}"
    if not applies_to_result:
        return check_row(name, "sourceAssertion", "unverified", expression, reason="This assertion does not apply to the exported state.")
    text = str(expression).strip()
    if metrics["solidCount"] != 1:
        return check_row(name, "sourceAssertion", "unverified", expression, reason="STEP import does not identify the source assertion's part.")
    if re.fullmatch(r"valid\s*\(\s*[A-Za-z_]\w*\s*\)", text, re.I):
        return check_row(name, "sourceAssertion", "pass" if metrics["valid"] else "fail", expression, metrics["valid"], reason="Checked from the imported STEP B-Rep.")
    dimensions = {"width": 0, "depth": 1, "height": 2}
    literal = r"([+-]?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)"
    identifier = r"\(\s*[A-Za-z_]\w*\s*\)"
    near = re.fullmatch(rf"near\s*\(\s*(width|depth|height)\s*{identifier}\s*,\s*{literal}\s*(?:mm)?\s*,\s*{literal}\s*\)", text, re.I)
    equal = re.fullmatch(rf"(width|depth|height)\s*{identifier}\s*==\s*{literal}\s*(?:mm)?", text, re.I)
    match = near or equal
    if match:
        axis = dimensions[match.group(1).lower()]
        expected = number(match.group(2))
        tolerance = number(match.group(3)) if near else 1e-6
        actual = metrics["extentsMm"][axis]
        usable = actual is not None and expected is not None and tolerance is not None and tolerance >= 0
        ok = usable and abs(actual - expected) <= tolerance
        return check_row(name, "sourceAssertion", "pass" if ok else "fail" if usable else "unverified", expression, actual, reason="Checked from FreeCAD STEP extents.", toleranceMm=tolerance)
    volume_near = re.fullmatch(rf"near\s*\(\s*volume\s*{identifier}\s*,\s*{literal}\s*,\s*{literal}\s*\)", text, re.I)
    if volume_near:
        expected, tolerance = map(number, volume_near.groups())
        actual = metrics["volumeMm3"]
        usable = actual is not None and expected is not None and tolerance is not None and tolerance >= 0
        ok = usable and abs(actual - expected) <= tolerance
        return check_row(name, "sourceAssertion", "pass" if ok else "fail" if usable else "unverified",
                         expression, actual, reason="Checked from FreeCAD STEP volume.", toleranceMm3=tolerance)
    hole_count = re.fullmatch(rf"hole_count\s*{identifier}\s*==\s*(\d+)", text, re.I)
    hole_diameter = re.fullmatch(rf"diameter\s*\(\s*holes\(\s*d\s*=\s*{literal}\s*(?:mm)?\s*\)\s*\)\s*==\s*{literal}\s*(?:mm)?", text, re.I)
    if hole_count or hole_diameter:
        kind = "holeCount" if hole_count else "holeDiameter"
        expected = number(hole_count.group(1) if hole_count else hole_diameter.group(2))
        if hole_diameter and number(hole_diameter.group(1)) != expected:
            return check_row(name, "sourceAssertion", "unverified", expression,
                             reason="The diameter filter and assertion target differ.")
        if hole_count and "counterboreProfile" in metrics:
            check = counterbore_check(index, expected, metrics["counterboreProfile"])
            return check_row(name, "sourceAssertion", check["status"], expression,
                             reason=check.get("reason") or check.get("basis"))
        if hole_count and "m17FlangeProfile" in metrics:
            check = m17_flange_check(index, expected, 0.1, metrics)
            return check_row(name, "sourceAssertion", check["status"], expression,
                             check.get("actual"), check.get("reason") or check.get("basis"))
        check = plate_bore_check(kind, index, expected, 0.01 if hole_diameter else 0.1, metrics.get("plateBores"))
        return check_row(name, "sourceAssertion", check["status"], expression, check.get("actual"),
                         reason=check.get("reason", check.get("basis")))
    thickness = re.fullmatch(rf"thickness\s*{identifier}\s*>=\s*{literal}\s*(?:mm)?", text, re.I)
    if thickness and "f41Walls" in metrics:
        profile = metrics["f41Walls"]
        values = profile.get("thicknessesMm")
        expected = number(thickness.group(1))
        if values is None or expected is None:
            return check_row(name, "sourceAssertion", "unverified", expression, reason=profile.get("reason"))
        actual = min(values)
        return check_row(name, "sourceAssertion", "pass" if actual + 1e-6 >= expected else "fail", expression, actual,
                         reason="Minimum measured wall thickness of the reconstructed FreeCAD B-Rep.")
    volume = re.fullmatch(rf"volume\s*{identifier}\s*(==|>=|>|<=|<)\s*{literal}", text, re.I)
    if volume:
        operator, raw_expected = volume.groups()
        expected = number(raw_expected)
        actual = metrics["volumeMm3"]
        if actual is None or expected is None:
            return check_row(name, "sourceAssertion", "unverified", expression, reason="Volume or requirement is not finite.")
        ok = {"==": lambda: abs(actual - expected) <= 1e-6, ">=": lambda: actual >= expected, ">": lambda: actual > expected, "<=": lambda: actual <= expected, "<": lambda: actual < expected}[operator]()
        return check_row(name, "sourceAssertion", "pass" if ok else "fail", expression, actual, reason="Checked from FreeCAD STEP volume.")
    return check_row(name, "sourceAssertion", "unverified", expression, reason="Assertion is not independently established by measured STEP dimensions, volume, or validity.")


def verify(path, task_id, checks, assertions):
    import FreeCAD
    import Import
    import Part

    shape = Part.read(path)
    if shape is None or shape.isNull():
        raise ValueError("STEP importer returned an empty shape")
    solids = list(shape.Solids)
    valid = bool(shape.isValid() and solids and all(solid.isValid() for solid in solids))
    box = shape.BoundBox
    extents = [number(box.XLength), number(box.YLength), number(box.ZLength)]
    volume = number(shape.Volume)

    body_count = None
    body_count_reason = None
    document = FreeCAD.newDocument("PairedStepVerifier")
    try:
        Import.insert(path, document.Name)
        imported = [obj for obj in document.Objects if hasattr(obj, "Shape") and not obj.Shape.isNull()]
        body_count = len(imported)
        if not imported:
            body_count_reason = "FreeCAD imported no shape-bearing STEP objects."
    except Exception as error:
        body_count_reason = f"FreeCAD STEP object import failed ({type(error).__name__})."
    finally:
        FreeCAD.closeDocument(document.Name)

    metrics = {
        "units": "mm",
        "extentsMm": extents,
        "volumeMm3": volume,
        "valid": valid,
        "solidCount": len(solids),
        "bodyCount": body_count,
        "bodyCountBasis": "Count of shape-bearing objects created by FreeCAD STEP import; feature history is not preserved by STEP.",
    }
    if body_count_reason:
        metrics["bodyCountReason"] = body_count_reason
    if task_id == "F41-printbracket":
        if valid and len(solids) == 1:
            try:
                metrics["f41Walls"] = measure_f41_walls(Part, FreeCAD.Vector, solids[0])
            except Exception as error:
                metrics["f41Walls"] = {"reason": f"FreeCAD wall reconstruction failed ({type(error).__name__})."}
        else:
            metrics["f41Walls"] = {"reason": "Wall reconstruction requires one valid STEP solid."}
    if task_id == "M18-counterbore":
        if valid and len(solids) == 1:
            try:
                metrics["counterboreProfile"] = measure_counterbore(Part, FreeCAD.Vector, solids[0].removeSplitter())
            except Exception as error:
                metrics["counterboreProfile"] = {"status": "unverified", "reason": f"FreeCAD profile measurement failed ({type(error).__name__})."}
        else:
            metrics["counterboreProfile"] = {"status": "unverified", "reason": "M18 profile measurement requires one valid STEP solid."}
    if task_id == "M20-gear":
        if valid and len(solids) == 1:
            metrics["m20ToothCount"] = measure_m20_tooth_count(Part, FreeCAD.Vector, solids[0])
        else:
            metrics["m20ToothCount"] = {"status": "unverified", "expectedToothCount": M20_TOOTH_COUNT,
                                         "reason": "M20 tooth-count measurement requires one valid STEP solid.",
                                         "basis": "FreeCAD imported STEP B-Rep; section and radial-profile evidence unavailable."}
    if valid and len(solids) == 1:
        reference = compare_reference(Part, FreeCAD.Vector, solids[0], task_id)
        if reference:
            metrics["referenceOverlap"] = reference
        if task_id == "M17-flange":
            try:
                solid = solids[0].removeSplitter()
                profile = measure_m17_flange(Part, FreeCAD.Vector, solid)
            except Exception as error:
                profile = {"status": "unverified", "reason": f"FreeCAD flange profile measurement failed ({type(error).__name__})."}
            metrics["m17FlangeProfile"] = profile
        bores = PLATES[task_id][3] if task_id in PLATES else []
        if task_id in ("I36-hole-edit", "I39-hole-param"):
            diameters = [number(check.get("value")) for check in checks if check.get("kind") == "holeDiameter"]
            if len(diameters) == 1 and diameters[0] is not None and diameters[0] > 0.2:
                bores = [(0, 0, diameters[0])]
        if task_id == "I40-drift":
            bores = [(-35, 0, 4), (35, 0, 4)]
        if task_id in CENTERED_BORE_FIXTURES:
            bores = [(0, 0, CENTERED_BORE_FIXTURES[task_id])]
        datum = next((check["datumMm"] for check in checks if check.get("kind") == "holeCount" and "datumMm" in check), None)
        if task_id == "M17-flange" and metrics["m17FlangeProfile"]["status"] != "unverified":
            profile = metrics["m17FlangeProfile"]
            bores = [(*hole["offsetMm"], hole["expectedDiameterMm"]) for hole in profile["interiorLoops"]]
            datum = profile["datumMm"]
        if bores:
            try:
                target = solid if task_id == "M17-flange" else solids[0].removeSplitter()
                metrics["plateBores"] = measure_plate_bores(Part, FreeCAD.Vector, target, bores, datum)
            except Exception:
                metrics["plateBores"] = None
    elif task_id == "M17-flange":
        metrics["m17FlangeProfile"] = {
            "status": "unverified", "reason": "M17 flange measurement requires one valid STEP solid."
        }
    if any(check.get("kind") in ("clearance", "noInterference") for check in checks):
        metrics["assembly"] = measure_assembly(solids)
    if task_id in RECTANGULAR_SHELLS | ROUND_SHELLS and valid:
        # X49 has separate corner bosses. The outer shell is the sole solid
        # spanning all six faces of the model's bounding box.
        coordinates = ("XMin", "YMin", "ZMin", "XMax", "YMax", "ZMax")
        shells = []
        for solid in solids:
            bounds = solid.BoundBox
            if all(abs(getattr(bounds, key) - getattr(box, key)) < 1e-5 for key in coordinates):
                shells.append(solid)
        if len(shells) == 1:
            metrics["shellSections"] = shell_sections(
                Part, FreeCAD.Vector, shells[0].removeSplitter(), task_id in RECTANGULAR_SHELLS
            )
    rows = [check_row("geometry", "geometry", "pass" if valid else "fail", "valid nonempty solid B-Rep", {"valid": valid, "solidCount": len(solids)})]
    if task_id == "M20-gear":
        rows.append(m20_tooth_count_check(metrics.get("m20ToothCount")))
    rows.extend(verify_check(check, index + 1, metrics) for index, check in enumerate(checks if isinstance(checks, list) else []))
    assertion_rows = []
    for phase in ("source", "edit"):
        expressions = assertions.get(phase, []) if isinstance(assertions, dict) else []
        applies = assertions.get(f"{phase}AppliesToResult", phase == "source") if isinstance(assertions, dict) else False
        assertion_rows.extend(verify_assertion(value, phase, index + 1, metrics, applies) for index, value in enumerate(expressions))
    all_rows = rows + assertion_rows
    status = "fail" if any(row["status"] == "fail" for row in all_rows) else "unverified" if any(row["status"] == "unverified" for row in all_rows) else "pass"
    return {
        "schema": "freecad-step-verification/v1",
        "taskId": task_id,
        "freecadVersion": ".".join(FreeCAD.Version()[:3]),
        "status": status,
        "metrics": metrics,
        "checks": rows,
        "assertions": assertion_rows,
    }


def verify_native_export(path, reference_path, task_id, format_name):
    import FreeCAD
    import Import
    import Mesh
    import Part

    reference = Part.read(reference_path)
    if reference.isNull() or not reference.isValid() or reference.Volume <= 0:
        return {"status": "unverified", "reason": "The final STEP reference is unavailable or invalid."}
    checks = []

    def row(name, passed, expected, actual):
        checks.append(check_row(name, "exportRoundTrip", "pass" if passed else "fail", expected, actual))

    if format_name == "step":
        solid = Part.read(path)
        row("solid", bool(solid.Solids and solid.isValid()), "valid solid", len(solid.Solids))
        bounds, volume = solid.BoundBox, solid.Volume
        if task_id == "E45-step":
            types = {type(face.Surface).__name__ for face in solid.Faces}
            row("analyticSurfaces", {"Cylinder", "Plane"} <= types, ["Cylinder", "Plane"], sorted(types))
    else:
        if format_name == "glb":
            document = FreeCAD.newDocument("PairedMeshVerifier")
            try:
                Import.insert(path, document.Name)
                facets = []
                for obj in document.Objects:
                    if not hasattr(obj, "Shape") or obj.Shape.isNull():
                        continue
                    points, triangles = obj.Shape.tessellate(0.1)
                    facets.extend(tuple(points[index] for index in triangle) for triangle in triangles)
                mesh = Mesh.Mesh(facets)
            finally:
                FreeCAD.closeDocument(document.Name)
        else:
            mesh = Mesh.Mesh(path)
        row("closedMesh", bool(mesh.CountFacets and mesh.isSolid() and not mesh.hasNonManifolds()
                               and not mesh.hasNonUniformOrientedFacets()),
            "nonempty closed manifold with consistent winding", mesh.CountFacets)
        bounds, volume = mesh.BoundBox, mesh.Volume
        if format_name == "3mf":
            with ZipFile(path) as archive:
                parts = [name for name in archive.namelist() if name.lower().endswith(".model")]
                unit = ElementTree.fromstring(archive.read(parts[0])).get("unit", "millimeter") if len(parts) == 1 else None
            row("unit", unit == "millimeter", "millimeter", unit)
    extents = [bounds.XLength, bounds.YLength, bounds.ZLength]
    reference_bounds = reference.BoundBox
    expected_extents = [reference_bounds.XLength, reference_bounds.YLength, reference_bounds.ZLength]
    row("roundTripExtents", all(abs(a - b) <= 0.5 for a, b in zip(extents, expected_extents)), expected_extents, extents)
    row("roundTripVolume", abs(volume - reference.Volume) <= reference.Volume * 0.01, reference.Volume, volume)
    if task_id == "E43-stl":
        expected = [40, 30, 20]
        row("promptDimensions", all(abs(a - b) <= 0.5 for a, b in zip(extents, expected)), expected, extents)
    if task_id == "E44-3mf":
        row("flangeDiameter", all(abs(d - 40) <= 0.5 for d in extents[:2]), [40, 40], extents[:2])
    return {
        "schema": "freecad-native-export-verification/v1",
        "freecadVersion": ".".join(FreeCAD.Version()[:3]),
        "status": "pass" if all(check["status"] == "pass" for check in checks) else "fail",
        "format": format_name,
        "checks": checks,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("step_path")
    parser.add_argument("--task-id", required=True)
    parser.add_argument("--checks-json", default="[]")
    parser.add_argument("--assertions-json", default="{}")
    parser.add_argument("--native-format", choices=("stl", "3mf", "step", "glb"))
    parser.add_argument("--compare-step")
    args = parser.parse_args()
    if bool(args.native_format) != bool(args.compare_step):
        parser.error("--native-format and --compare-step must be used together")
    try:
        if args.native_format:
            result = verify_native_export(args.step_path, args.compare_step, args.task_id, args.native_format)
        else:
            result = verify(args.step_path, args.task_id, json.loads(args.checks_json), json.loads(args.assertions_json))
        code = 0
    except Exception as error:
        result = {"schema": "freecad-step-verification/v1", "taskId": args.task_id, "status": "error", "reason": f"{type(error).__name__}: FreeCAD could not verify the STEP artifact."}
        code = 1
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
