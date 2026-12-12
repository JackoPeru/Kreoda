#!/usr/bin/env python3
"""Slice caller-supplied STL files with an isolated Bambu Studio CLI run."""

import argparse
import ctypes
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path


TASKS = {
    "F41-printbracket": {
        "title": "Printable bracket",
        "prompt": "A printable 60 × 40 × 30 bracket with 3 mm walls and no thin features.",
    },
    "F42-overhang": {
        "title": "Overhang awareness",
        "prompt": "A 50 × 50 × 30 L bracket; report support needs for FDM.",
    },
}
TIME_LINES = (
    ("total estimated time", re.compile(r"(?:^|;)\s*total\s+estimated\s+time\s*[:=]\s*([^;]+)", re.I)),
    ("estimated printing time", re.compile(r"(?:^|;)\s*estimated\s+printing\s+time(?:\s*\([^)]*\))?\s*[:=]\s*([^;]+)", re.I)),
    ("model printing time", re.compile(r"(?:^|;)\s*model\s+printing\s+time\s*[:=]\s*([^;]+)", re.I)),
)
DURATION_PART = re.compile(r"(\d+(?:\.\d+)?)\s*(d(?:ays?)?|h(?:ours?)?|m(?:in(?:utes?)?)?|s(?:ec(?:onds?)?)?)\b", re.I)
FILAMENT_LINE = re.compile(
    r"^\s*;\s*(?P<total>total\s+)?filament\s+(?P<metric>used|length|volume|weight)\s*\[(?P<unit>[^]]+)\]\s*[:=]\s*(?P<value>[+-]?\d+(?:\.\d+)?)",
    re.I,
)
FEATURE_LINE = re.compile(r"^\s*;\s*(?:TYPE|FEATURE)\s*:\s*(.*?)\s*$", re.I)
EXTRUSION_LINE = re.compile(r"^\s*G[01]\b.*\bE([+-]?\d+(?:\.\d+)?)", re.I)
SUPPORT_SETTING = re.compile(r"^\s*;\s*enable_support\s*=\s*(.*?)\s*$", re.I)


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def validate_config(path, label, expected_type, required):
    try:
        config = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"cannot read {label} JSON: {error}") from error
    if not isinstance(config, dict):
        raise ValueError(f"{label} config must be a JSON object")
    if config.get("type") != expected_type:
        raise ValueError(f"{label} config must have type {expected_type!r}")
    if config.get("inherits"):
        raise ValueError(f"{label} config is a preset delta; flatten its inherits chain first")
    missing = [key for key in required if key not in config]
    if missing:
        raise ValueError(f"{label} config is incomplete; missing: {', '.join(missing)}")
    return config


def file_version(path):
    if os.name != "nt":
        return None
    try:
        version = ctypes.WinDLL("version", use_last_error=True)
        ignored = ctypes.c_uint(0)
        version.GetFileVersionInfoSizeW.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint)]
        version.GetFileVersionInfoSizeW.restype = ctypes.c_uint
        size = version.GetFileVersionInfoSizeW(str(path), ctypes.byref(ignored))
        if not size:
            return None
        data = ctypes.create_string_buffer(size)
        version.GetFileVersionInfoW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint, ctypes.c_uint, ctypes.c_void_p]
        version.GetFileVersionInfoW.restype = ctypes.c_int
        if not version.GetFileVersionInfoW(str(path), 0, size, data):
            return None
        value = ctypes.c_void_p()
        length = ctypes.c_uint()
        version.VerQueryValueW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_uint)]
        version.VerQueryValueW.restype = ctypes.c_int
        if not version.VerQueryValueW(data, "\\", ctypes.byref(value), ctypes.byref(length)):
            return None

        class FixedInfo(ctypes.Structure):
            _fields_ = [("signature", ctypes.c_uint), ("struct_version", ctypes.c_uint),
                        ("file_version_ms", ctypes.c_uint), ("file_version_ls", ctypes.c_uint)]

        fixed = ctypes.cast(value, ctypes.POINTER(FixedInfo)).contents
        parts = (fixed.file_version_ms >> 16, fixed.file_version_ms & 0xFFFF,
                 fixed.file_version_ls >> 16, fixed.file_version_ls & 0xFFFF)
        return ".".join(f"{part:02d}" if index < 3 else str(part) for index, part in enumerate(parts))
    except (AttributeError, OSError, ValueError):
        return None


def duration_seconds(value):
    clock = re.fullmatch(r"\s*(\d{1,3}):(\d{2}):(\d{2})\s*", value)
    if clock:
        hours, minutes, seconds = map(float, clock.groups())
        return hours * 3600 + minutes * 60 + seconds
    factors = {"d": 86400, "day": 86400, "days": 86400, "h": 3600, "hour": 3600,
               "hours": 3600, "m": 60, "min": 60, "minute": 60, "minutes": 60,
               "s": 1, "sec": 1, "second": 1, "seconds": 1}
    parts = DURATION_PART.findall(value)
    if not parts:
        return None
    return sum(float(number) * factors[unit.lower()] for number, unit in parts)


def inspect_gcode(data):
    text = data.decode("utf-8-sig", errors="replace")
    print_time = None
    time_source = None
    filament_values = {}
    filament_entries = []
    type_lines = 0
    support_markers = 0
    support_extrusions = 0
    support_enabled = None
    in_support = False
    extrusion_re = EXTRUSION_LINE

    lines = text.splitlines()
    for label, pattern in TIME_LINES:
        for line in lines:
            match = pattern.search(line)
            if match and (seconds := duration_seconds(match.group(1))) is not None:
                print_time = seconds
                time_source = label
                break
        if print_time is not None:
            break
    for line in lines:
        match = SUPPORT_SETTING.match(line)
        if match:
            support_enabled = match.group(1).strip().lower() in ("1", "true", "yes")
        match = FILAMENT_LINE.match(line)
        if match:
            unit = match.group("unit").strip().lower().replace("^", "").replace("³", "3")
            amount = float(match.group("value"))
            metric = match.group("metric").lower()
            untrusted_volume = metric == "volume" and unit == "cm3"
            entry = {"unit": unit, "value": None if untrusted_volume else amount, "metric": metric,
                     "total": bool(match.group("total")), "line": line.strip()}
            if untrusted_volume:
                entry["valueStatus"] = "raw comment retained; scaled volume not normalized"
            else:
                filament_values.setdefault(unit, []).append(entry)
            filament_entries.append(entry)
        match = FEATURE_LINE.match(line)
        if match:
            type_lines += 1
            in_support = "support" in match.group(1).lower()
            if in_support:
                support_markers += 1
        if in_support:
            extrusion = extrusion_re.match(line)
            if extrusion and float(extrusion.group(1)) > 0:
                support_extrusions += 1

    filament = {}
    for unit, entries in filament_values.items():
        totals = [entry["value"] for entry in entries if entry["total"]]
        filament[unit] = sum(totals or [entry["value"] for entry in entries])
    support = None
    support_basis = None
    if type_lines:
        support = support_extrusions > 0
        support_basis = "Bambu G-code TYPE/FEATURE markers and positive extrusion moves"
    return {
        "printTimeSeconds": print_time,
        "printTimeSource": time_source,
        "filamentUsed": filament or None,
        "filamentEntries": filament_entries,
        "supportDetected": support,
        "supportDetectionBasis": support_basis,
        "supportEnabled": support_enabled,
        "supportFeatureMarkers": support_markers,
        "supportExtrusionMoves": support_extrusions,
    }


def result_json_metrics(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError):
        return None
    plates = data.get("sliced_plates", []) if isinstance(data, dict) else []
    if not isinstance(plates, list) or not plates:
        return {"reportedMessage": data.get("error_string")} if isinstance(data, dict) else None
    times = [plate.get("total_predication", plate.get("main_predication")) for plate in plates if isinstance(plate, dict)]
    times = [float(value) for value in times if isinstance(value, (int, float)) and value > 0]
    grams = [filament.get("total_used_g") for plate in plates if isinstance(plate, dict)
             for filament in plate.get("filaments", []) if isinstance(filament, dict)]
    grams = [float(value) for value in grams if isinstance(value, (int, float)) and value >= 0]
    feature_times = {}
    for plate in plates:
        for feature, seconds in (plate.get("feature_type_times") or {}).items():
            feature_times[feature] = feature_times.get(feature, 0.0) + float(seconds)
    support_features = [value for key, value in feature_times.items() if "support" in key.lower()]
    has_feature_metrics = any(isinstance(plate.get("feature_type_times"), dict) and plate["feature_type_times"]
                              for plate in plates if isinstance(plate, dict))
    support = any(value > 0 for value in support_features) if support_features else (False if has_feature_metrics else None)
    return {
        "reportedMessage": data.get("error_string"),
        "printTimeSeconds": sum(times) if times else None,
        "filamentUsedGrams": sum(grams) if grams else None,
        "supportDetected": support,
        "featureTypeTimesSeconds": feature_times,
        "peakRssMb": data.get("peak_rss_mb"),
        "triangleCount": sum(plate.get("triangle_count", 0) for plate in plates if isinstance(plate, dict)),
    }


def output_gcode(output_dir, out_root):
    paths = sorted(path for path in output_dir.rglob("*.gcode") if path.is_file())
    if not paths:
        raise ValueError("Bambu Studio produced no G-code in the output project")
    result_path = output_dir / "result.json"
    slicer_result = result_json_metrics(result_path) if result_path.is_file() else None
    results = []
    for path in paths:
        data = path.read_bytes()
        if not data:
            raise ValueError(f"Bambu Studio produced empty G-code: {path.name}")
        metrics = inspect_gcode(data)
        if slicer_result:
            if metrics["printTimeSeconds"] is None and slicer_result.get("printTimeSeconds") is not None:
                metrics["printTimeSeconds"] = slicer_result["printTimeSeconds"]
                metrics["printTimeSource"] = "Bambu result.json total_predication"
            if metrics["filamentUsed"] is None and slicer_result.get("filamentUsedGrams") is not None:
                metrics["filamentUsed"] = {"g": slicer_result["filamentUsedGrams"]}
                metrics["filamentSource"] = "Bambu result.json total_used_g"
            if metrics["supportDetected"] is None and slicer_result.get("supportDetected") is not None:
                metrics["supportDetected"] = slicer_result["supportDetected"]
                metrics["supportDetectionBasis"] = "Bambu result.json feature_type_times"
        results.append({"path": str(path.relative_to(out_root)).replace("\\", "/"),
                        "bytes": len(data), **metrics})
    return results, slicer_result


def run_variant(args, out_root, mode, support_value):
    run_root = out_root / mode
    output_dir = run_root / "output"
    isolation = run_root / "isolation"
    datadir = isolation / "datadir"
    appdata = isolation / "APPDATA"
    localappdata = isolation / "LOCALAPPDATA"
    if output_dir.exists() and any(output_dir.iterdir()):
        return {"mode": mode, "requestedSupport": support_value, "status": "failed",
                "error": f"output project directory must be empty: {output_dir}"}
    for directory in (output_dir, datadir, appdata, localappdata,
                      isolation / "XDG_CONFIG_HOME", isolation / "XDG_DATA_HOME"):
        directory.mkdir(parents=True, exist_ok=True)
    # This installed build can fail 3MF export after slicing an STL; keep its G-code and result.json.
    command = [
        str(args.exe), "--debug", "3", "--slice", "1", "--orient", "1", "--arrange", "1",
        "--load-settings", f"{args.machine};{args.process}",
        "--load-filaments", str(args.filament), "--outputdir", str(output_dir),
        "--datadir", str(datadir),
    ]
    if support_value is not None:
        command.append(f"--enable-support={1 if support_value else 0}")
    command.append(str(args.stl))

    env = os.environ.copy()
    env.update({
        "APPDATA": str(appdata),
        "LOCALAPPDATA": str(localappdata),
        "XDG_CONFIG_HOME": str(isolation / "XDG_CONFIG_HOME"),
        "XDG_DATA_HOME": str(isolation / "XDG_DATA_HOME"),
    })
    process_options = {}
    if os.name == "nt":
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = 0
        process_options.update(startupinfo=startup, creationflags=subprocess.CREATE_NO_WINDOW)

    started = time.monotonic()
    stdout_path = run_root / "stdout.txt"
    stderr_path = run_root / "stderr.txt"
    result = {"mode": mode, "requestedSupport": support_value, "command": command,
              "project": str(output_dir.relative_to(out_root)).replace("\\", "/"),
              "stdout": str(stdout_path.relative_to(out_root)).replace("\\", "/"),
              "stderr": str(stderr_path.relative_to(out_root)).replace("\\", "/")}
    try:
        completed = subprocess.run(command, cwd=args.exe.parent, env=env, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   timeout=args.timeout, check=False, **process_options)
        (stdout_path).write_bytes(completed.stdout)
        (stderr_path).write_bytes(completed.stderr)
        return_code = completed.returncode
        if os.name == "nt" and return_code >= 2**31:
            return_code -= 2**32
        result["exitCode"] = return_code
        if return_code != 0:
            raise ValueError(f"Bambu Studio exited with code {return_code}")
        result["gcode"], result["slicerResult"] = output_gcode(output_dir, out_root)
        result["resultJson"] = str((output_dir / "result.json").relative_to(out_root)).replace("\\", "/") \
            if (output_dir / "result.json").is_file() else None
        result["status"] = "sliced"
    except subprocess.TimeoutExpired as error:
        result["status"] = "failed"
        result["error"] = f"Bambu Studio timed out after {args.timeout:g} seconds"
        stdout_path.write_bytes(error.stdout or b"")
        stderr_path.write_bytes(error.stderr or b"")
    except (OSError, ValueError) as error:
        result["status"] = "failed"
        result["error"] = str(error)
    result["elapsedSeconds"] = round(time.monotonic() - started, 3)
    return result


def compare_variants(results):
    by_mode = {result["mode"]: result for result in results}
    on, off = by_mode.get("support-on"), by_mode.get("support-off")
    comparison = {"feasible": bool(on and off and on.get("status") == off.get("status") == "sliced")}
    if not comparison["feasible"]:
        return comparison
    on_gcode, off_gcode = on["gcode"][0], off["gcode"][0]
    on_time, off_time = on_gcode.get("printTimeSeconds"), off_gcode.get("printTimeSeconds")
    comparison["onMinusOffPrintTimeSeconds"] = round(on_time - off_time, 3) if on_time is not None and off_time is not None else None
    on_filament, off_filament = on_gcode.get("filamentUsed") or {}, off_gcode.get("filamentUsed") or {}
    comparison["onMinusOffFilament"] = {
        unit: round(on_filament[unit] - off_filament[unit], 4)
        for unit in sorted(on_filament.keys() & off_filament.keys())
    }
    comparison["supportDetected"] = {"on": on_gcode.get("supportDetected"), "off": off_gcode.get("supportDetected")}
    comparison["supportEnabled"] = {"on": on_gcode.get("supportEnabled"), "off": off_gcode.get("supportEnabled")}
    return comparison


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--task", choices=TASKS, required=True)
    parser.add_argument("--stl", type=Path, required=True, help="caller-supplied STL mesh")
    parser.add_argument("--exe", type=Path, required=True, help="installed Bambu Studio executable")
    parser.add_argument("--machine", type=Path, required=True, help="full machine JSON config")
    parser.add_argument("--process", type=Path, required=True, help="full process JSON config")
    parser.add_argument("--filament", type=Path, required=True, help="full filament JSON config")
    parser.add_argument("--out", type=Path, required=True, help="project directory for results and isolated app data")
    parser.add_argument("--support-mode", choices=("compare", "on", "off", "config"), default="compare")
    parser.add_argument("--timeout", type=float, default=300, help="seconds per slice (default: 300)")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    paths = (args.stl, args.exe, args.machine, args.process, args.filament)
    missing = [str(path) for path in paths if not path.is_file()]
    if missing:
        raise ValueError("missing input file(s): " + ", ".join(missing))
    if args.stl.suffix.lower() != ".stl" or args.stl.stat().st_size == 0:
        raise ValueError("--stl must name a nonempty .stl file")
    if args.timeout <= 0:
        raise ValueError("--timeout must be positive")
    validate_config(args.machine, "machine", "machine", ("printer_model", "printer_technology", "nozzle_diameter"))
    validate_config(args.process, "process", "process", ("layer_height", "wall_loops", "enable_support"))
    validate_config(args.filament, "filament", "filament", ("filament_type", "filament_diameter", "nozzle_temperature"))
    args.stl = args.stl.resolve()
    args.exe = args.exe.resolve()
    args.machine = args.machine.resolve()
    args.process = args.process.resolve()
    args.filament = args.filament.resolve()
    out_root = args.out.resolve()
    out_root.mkdir(parents=True, exist_ok=True)

    if args.support_mode == "compare":
        modes = (("support-off", False), ("support-on", True))
    elif args.support_mode == "config":
        modes = (("configured", None),)
    else:
        support = args.support_mode == "on"
        modes = ((f"support-{'on' if support else 'off'}", support),)

    config_report = {
        label: {"path": str(path), "sha256": sha256(path)}
        for label, path in (("machine", args.machine), ("process", args.process), ("filament", args.filament))
    }
    report = {
        "schemaVersion": 1,
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "task": {"id": args.task, **TASKS[args.task]},
        "inputStl": {"path": str(args.stl), "bytes": args.stl.stat().st_size, "sha256": sha256(args.stl)},
        "application": {"path": str(args.exe), "fileVersion": file_version(args.exe)},
        "configs": config_report,
        "supportMode": args.support_mode,
        "results": [],
    }
    for mode, support_value in modes:
        report["results"].append(run_variant(args, out_root, mode, support_value))
    if args.support_mode == "compare":
        report["supportComparison"] = compare_variants(report["results"])
    report["status"] = "sliced" if all(item.get("status") == "sliced" for item in report["results"]) else "failed"
    report_path = out_root / "report.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({"status": report["status"], "report": str(report_path),
                      "results": [{"mode": item["mode"], "status": item.get("status"), "error": item.get("error")}
                                  for item in report["results"]]}, ensure_ascii=False))
    return 0 if report["status"] == "sliced" else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ValueError as error:
        print(f"bench-print-slicer: {error}", file=sys.stderr)
        sys.exit(2)
