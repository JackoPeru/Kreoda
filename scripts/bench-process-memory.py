#!/usr/bin/env python3
"""Sample MCP process-tree working set only during model/eval tool calls."""

import argparse
import json
import platform
import sys
import threading
import time

SCHEMA = "paired-cad-process-memory/v1"
INCLUSION_BASIS = "Sum psutil Process.memory_info().rss for MCP PID and recursively observed descendants at each complete sample; sampler excluded."
WINDOW_BASIS = "Task model/eval MCP tool-call intervals, including seed modeling; unit setup, provider waits, export, and verification excluded."
SAMPLING_NOTE = "50 ms target polling plus immediate window-boundary samples; shorter peaks between samples can be missed."


def emit(value):
    print(json.dumps(value, separators=(",", ":")), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--interval-ms", type=int, default=50)
    args = parser.parse_args()
    if args.pid <= 0 or args.interval_ms <= 0:
        parser.error("--pid and --interval-ms must be positive integers")

    try:
        import psutil
    except Exception as error:
        emit({"type": "ready", "status": "unmeasured", "reason": f"psutil unavailable ({type(error).__name__})"})
        return 0

    class Sampler:
        def __init__(self):
            self.pid = args.pid
            self.interval_ms = args.interval_ms
            self.lock = threading.RLock()
            self.done = threading.Event()
            self.active = None
            self.windows = []
            self.sample_count = 0
            self.attempted_sample_count = 0
            self.missing_sample_count = 0
            self.incomplete_sample_count = 0
            self.omitted_process_count = 0
            self.vanished_process_count = 0
            self.inaccessible_process_count = 0
            self.peak_bytes = None
            self.max_process_count = 0
            self.reason = None
            try:
                root = psutil.Process(self.pid)
                self.create_time = root.create_time()
            except psutil.Error as error:
                self.create_time = None
                self.reason = f"MCP process unavailable at sampler start ({type(error).__name__})"
            self.worker = threading.Thread(target=self._sample_loop, daemon=True)
            self.worker.start()

        def _record_omitted(self, *, vanished=False, inaccessible=False):
            self.omitted_process_count += 1
            self.active["omittedProcessCount"] += 1
            if vanished:
                self.vanished_process_count += 1
                self.active["vanishedProcessCount"] += 1
            if inaccessible:
                self.inaccessible_process_count += 1
                self.active["inaccessibleProcessCount"] += 1

        def _sample_loop(self):
            while not self.done.wait(self.interval_ms / 1000):
                with self.lock:
                    if self.active is not None:
                        self._sample_locked()

        def _sample_locked(self):
            if self.active is None:
                return
            self.attempted_sample_count += 1
            self.active["attemptedSampleCount"] += 1
            sample_time = time.monotonic()
            previous_sample = self.active["lastAttemptMonotonic"]
            if previous_sample is not None:
                self.active["maxObservedIntervalMs"] = max(
                    self.active["maxObservedIntervalMs"], (sample_time - previous_sample) * 1000
                )
            self.active["lastAttemptMonotonic"] = sample_time
            try:
                root = psutil.Process(self.pid)
                if self.create_time is None or root.create_time() != self.create_time:
                    raise psutil.NoSuchProcess(self.pid)
                processes = {process.pid: process for process in [root, *root.children(recursive=True)]}
            except psutil.NoSuchProcess:
                self.missing_sample_count += 1
                self.active["missingSampleCount"] += 1
                self.incomplete_sample_count += 1
                self.active["incompleteSampleCount"] += 1
                self._record_omitted(vanished=True)
                return
            except psutil.AccessDenied:
                self.incomplete_sample_count += 1
                self.active["incompleteSampleCount"] += 1
                self._record_omitted(inaccessible=True)
                return
            rss_total = 0
            sampled = 0
            incomplete = False
            root_sampled = False
            for pid, process in processes.items():
                try:
                    rss_total += process.memory_info().rss
                    sampled += 1
                    if pid == self.pid:
                        root_sampled = True
                except psutil.NoSuchProcess:
                    incomplete = True
                    self._record_omitted(vanished=True)
                except psutil.AccessDenied:
                    incomplete = True
                    self._record_omitted(inaccessible=True)
            if not root_sampled:
                self.missing_sample_count += 1
                self.active["missingSampleCount"] += 1
                incomplete = True
                if self.pid not in processes:
                    self._record_omitted(vanished=True)
            if incomplete:
                self.incomplete_sample_count += 1
                self.active["incompleteSampleCount"] += 1
                return
            self.sample_count += 1
            self.active["sampleCount"] += 1
            self.active["peakWorkingSetBytes"] = max(self.active["peakWorkingSetBytes"] or 0, rss_total)
            self.peak_bytes = max(self.peak_bytes or 0, rss_total)
            self.max_process_count = max(self.max_process_count, sampled)

        def start_window(self):
            with self.lock:
                if self.active is not None:
                    raise RuntimeError("memory window already active")
                self.active = {
                    "window": len(self.windows) + 1,
                    "startedMonotonic": time.monotonic(),
                    "sampleCount": 0,
                    "attemptedSampleCount": 0,
                    "missingSampleCount": 0,
                    "incompleteSampleCount": 0,
                    "omittedProcessCount": 0,
                    "vanishedProcessCount": 0,
                    "inaccessibleProcessCount": 0,
                    "lastAttemptMonotonic": None,
                    "maxObservedIntervalMs": 0,
                    "peakWorkingSetBytes": None,
                }
                self._sample_locked()
                return {key: value for key, value in self.active.items() if key != "startedMonotonic"}

        def stop_window(self):
            with self.lock:
                if self.active is None:
                    raise RuntimeError("no active memory window")
                self._sample_locked()
                window = self.active
                duration_ms = (time.monotonic() - window.pop("startedMonotonic")) * 1000
                window.pop("lastAttemptMonotonic", None)
                window["maxObservedIntervalMs"] = round(window["maxObservedIntervalMs"], 3)
                window["durationMs"] = round(duration_ms, 3)
                self.windows.append(window)
                self.active = None
                return window

        def finish(self):
            with self.lock:
                if self.active is not None:
                    self.stop_window()
                self.done.set()
            self.worker.join(timeout=1)
            status = "measured" if self.sample_count else "unmeasured"
            reason = None
            if not self.sample_count:
                reason = self.reason or (
                    "All process-tree samples were incomplete" if self.incomplete_sample_count else
                    "MCP process was absent during all modelling windows" if self.attempted_sample_count else
                    "No model/eval tool-call windows were observed"
                )
            if self.omitted_process_count:
                omission = (
                    f"{self.omitted_process_count} required process reading(s) omitted "
                    f"({self.vanished_process_count} vanished, {self.inaccessible_process_count} inaccessible); "
                    "incomplete snapshots excluded"
                )
                reason = f"{reason}; {omission}" if reason else omission
            return {
                "type": "summary",
                "schema": SCHEMA,
                "status": status,
                "metric": "peakWorkingSetBytes",
                "peakWorkingSetBytes": self.peak_bytes,
                "reason": reason,
                "targetPid": self.pid,
                "sampler": "psutil",
                "samplerVersion": psutil.__version__,
                "pythonVersion": platform.python_version(),
                "intervalMs": self.interval_ms,
                "samplingNote": SAMPLING_NOTE,
                "windowCount": len(self.windows),
                "sampleCount": self.sample_count,
                "attemptedSampleCount": self.attempted_sample_count,
                "missingSampleCount": self.missing_sample_count,
                "incompleteSampleCount": self.incomplete_sample_count,
                "omittedProcessCount": self.omitted_process_count,
                "vanishedProcessCount": self.vanished_process_count,
                "inaccessibleProcessCount": self.inaccessible_process_count,
                "maxProcessCount": self.max_process_count,
                "inclusionBasis": INCLUSION_BASIS,
                "windowBasis": WINDOW_BASIS,
                "windows": self.windows,
            }

    sampler = Sampler()
    emit({
        "type": "ready",
        "status": "ready" if sampler.create_time is not None else "unmeasured",
        "reason": sampler.reason,
        "targetPid": args.pid,
        "sampler": "psutil",
        "samplerVersion": psutil.__version__,
        "pythonVersion": platform.python_version(),
        "intervalMs": args.interval_ms,
        "samplingNote": SAMPLING_NOTE,
        "inclusionBasis": INCLUSION_BASIS,
        "windowBasis": WINDOW_BASIS,
    })
    if sampler.create_time is None:
        sampler.done.set()
        sampler.worker.join(timeout=1)
        return 0

    for line in sys.stdin:
        try:
            command = json.loads(line).get("op")
            if command == "start":
                emit({"type": "window_started", **sampler.start_window()})
            elif command == "stop":
                emit({"type": "window_stopped", **sampler.stop_window()})
            elif command == "finish":
                emit(sampler.finish())
                return 0
            else:
                emit({"type": "error", "reason": "unknown sampler command"})
        except Exception as error:
            emit({"type": "error", "reason": f"sampler command failed ({type(error).__name__})"})
    emit(sampler.finish())
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130)
