"""Conservative FreeCAD pair checks for imported STEP assembly solids."""

import itertools
import math


def measure_assembly(solids):
    """Measure imported TopoShape solids; inputs and FreeCAD geometry use mm."""
    result = {
        "schema": "freecad-step-assembly/v1",
        "status": "unverified",
        "evaluatable": False,
        "units": {"distance": "mm", "volume": "mm3"},
        "shapeCount": 0,
        "pairCount": 0,
        "pairsChecked": 0,
        "pairsComplete": 0,
        "noInterference": None,
        "minimumSurfaceDistanceMm": None,
        "surfaceDistanceComplete": False,
        "pairs": [],
    }

    try:
        import Part

        linear_tolerance = float(Part.Precision.confusion())
        if not math.isfinite(linear_tolerance) or linear_tolerance <= 0:
            raise ValueError("invalid FreeCAD confusion tolerance")
    except Exception as error:
        result["reason"] = f"FreeCAD tolerance unavailable ({type(error).__name__})"
        return result

    result["distanceToleranceMm"] = linear_tolerance
    try:
        shapes = list(solids)
    except Exception as error:
        result["reason"] = f"solid collection unreadable ({type(error).__name__})"
        return result

    result["shapeCount"] = len(shapes)
    result["pairCount"] = len(shapes) * (len(shapes) - 1) // 2
    if result["pairCount"] == 0:
        result["reason"] = "fewer than two solids; clearance and interference are not established"
        return result

    valid = []
    for shape in shapes:
        try:
            valid.append(
                shape is not None
                and shape.ShapeType == "Solid"
                and not shape.isNull()
                and bool(shape.isValid())
            )
        except Exception:
            valid.append(False)

    distances = []
    found_interference = False
    all_complete = True
    for first_index, second_index in itertools.combinations(range(len(shapes)), 2):
        pair = {
            "solids": [first_index + 1, second_index + 1],
            "status": "unverified",
            "classification": "unverified",
            "commonVolumeMm3": None,
            "volumeToleranceMm3": None,
            "surfaceDistanceMm": None,
            "distanceToleranceMm": linear_tolerance,
            "errors": [],
        }
        if not valid[first_index] or not valid[second_index]:
            pair["errors"].append("invalid or non-solid input")
            all_complete = False
            result["pairs"].append(pair)
            continue

        common = None
        volume = None
        distance = None
        try:
            common = shapes[first_index].common(shapes[second_index])
            volume = 0.0 if common.isNull() else float(common.Volume)
            area = 0.0 if common.isNull() else float(common.Area)
            if not math.isfinite(volume) or volume < 0 or not math.isfinite(area) or area < 0:
                raise ValueError("non-finite or negative common geometry")
            # OCCT confusion is a length; multiplying by common boundary area
            # yields a scale-aware volume tolerance. The cubic floor covers tiny solids.
            volume_tolerance = max(linear_tolerance ** 3, area * linear_tolerance)
            pair["commonVolumeMm3"] = volume
            pair["volumeToleranceMm3"] = volume_tolerance
        except Exception as error:
            pair["errors"].append(f"common failed ({type(error).__name__})")
            volume = None
            volume_tolerance = None

        try:
            distance = float(shapes[first_index].distToShape(shapes[second_index])[0])
            if not math.isfinite(distance) or distance < 0:
                raise ValueError("invalid surface distance")
            pair["surfaceDistanceMm"] = distance
            distances.append(distance)
        except Exception as error:
            pair["errors"].append(f"distance failed ({type(error).__name__})")

        if volume is not None and distance is not None:
            result["pairsChecked"] += 1
            if volume > volume_tolerance:
                pair["classification"] = "interference"
                pair["interference"] = True
                pair["contact"] = False
                found_interference = True
            elif volume == 0 and distance <= linear_tolerance:
                pair["classification"] = "contact"
                pair["interference"] = False
                pair["contact"] = True
            elif volume == 0:
                pair["classification"] = "separated"
                pair["interference"] = False
                pair["contact"] = False
            else:
                pair["classification"] = "indeterminate"
                pair["interference"] = None
                pair["contact"] = None
                pair["errors"].append("positive common volume is below the reliable measurement tolerance")

        if not pair["errors"] and pair["classification"] != "indeterminate":
            pair["status"] = "measured"
            result["pairsComplete"] += 1
        elif pair["classification"] != "unverified":
            pair["status"] = "partial"
        else:
            all_complete = False
        if pair["classification"] == "indeterminate" or pair["errors"]:
            all_complete = False
        result["pairs"].append(pair)

    result["minimumSurfaceDistanceMm"] = min(distances) if distances else None
    result["surfaceDistanceComplete"] = len(distances) == result["pairCount"]
    result["noInterference"] = False if found_interference else True if all_complete else None
    result["evaluatable"] = all_complete and result["pairsComplete"] == result["pairCount"]
    result["status"] = "measured" if result["evaluatable"] else "unverified"
    if not result["evaluatable"]:
        result["reason"] = "one or more solids or pair measurements could not be fully evaluated"
    return result
