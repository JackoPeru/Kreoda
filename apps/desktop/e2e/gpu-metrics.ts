import type { ElectronApplication, Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";

interface GpuSample {
  adapter: number;
  vendorId: number;
  deviceId: number;
  software: boolean;
  segmentGroup: "local" | "nonlocal";
  status: number;
  usageBytes: number | null;
  budgetBytes: number | null;
}

const GPU_MEMORY_BUDGET_MS = 5_000;
const MAX_STALE_GPU_PID_RETRIES = 2;

type GpuProcess = { pid: number; samples: GpuSample[] };

function remainingGpuMemoryBudget(deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("GPU memory sampling exceeded 5 seconds");
  return Math.ceil(remaining);
}

function withinGpuMemoryBudget<T>(promise: Promise<T>, deadline: number): Promise<T> {
  const timeoutMs = remainingGpuMemoryBudget(deadline);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("GPU memory sampling exceeded 5 seconds")), timeoutMs);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

function isStaleGpuPidFailure(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const failure = error as { status?: unknown; stderr?: unknown };
  const stderr = typeof failure.stderr === "string" ? failure.stderr
    : Buffer.isBuffer(failure.stderr) ? failure.stderr.toString("utf8") : "";
  return failure.status === 2 && stderr.trim() === "OpenProcess failed: 87";
}

function gpuMemoryResult(processes: Map<number, GpuProcess>, reason?: string) {
  const rows = [...processes.values()];
  const available = rows.some(row => row.samples.some(sample => sample.status >= 0));
  return { available, processes: rows, ...(!available && reason ? { reason } : {}) };
}

export async function gpuMemory(app: ElectronApplication) {
  const deadline = Date.now() + GPU_MEMORY_BUDGET_MS;
  const currentGpuPids = () => withinGpuMemoryBudget(app.evaluate(({ app }) =>
    app.getAppMetrics().filter(row => row.type === "GPU").map(row => row.pid),
  ), deadline);
  const executable = path.resolve(import.meta.dirname,
    "../../../native/diagnostics/gpu-memory/build/Release/kreoda-gpu-memory.exe");
  const processes = new Map<number, GpuProcess>();
  let pids = [...new Set(await currentGpuPids())];
  let staleRetries = 0;

  for (;;) {
    let sawStalePid = false;
    for (const pid of pids) {
      if (processes.has(pid)) continue;
      try {
        const row = JSON.parse(execFileSync(executable, [String(pid)], {
          encoding: "utf8", windowsHide: true, timeout: remainingGpuMemoryBudget(deadline),
        })) as GpuProcess;
        if (row.pid !== pid) throw new Error("GPU probe PID mismatch");
        processes.set(pid, row);
      } catch (error) {
        if (!isStaleGpuPidFailure(error)) throw error;
        sawStalePid = true;
      }
    }

    if (!sawStalePid) return gpuMemoryResult(processes);
    if (staleRetries >= MAX_STALE_GPU_PID_RETRIES) {
      return gpuMemoryResult(processes, "GPU process changed during memory sampling");
    }
    ++staleRetries;
    pids = [...new Set(await currentGpuPids())];
    if (pids.length === 0) return gpuMemoryResult(processes, "GPU process exited during memory sampling");
  }
}

/** Queue completion after prior viewport GL commands; excludes compositor/presentation. */
export async function gpuCompletion(window: Page) {
  return window.evaluate(async () => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="viewport"] canvas');
    const gl = canvas?.getContext("webgl2");
    if (!gl || gl.isContextLost()) throw new Error("Viewport WebGL2 context unavailable");
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
    const started = performance.now();
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) throw new Error("GPU fence creation failed");
    try {
      gl.flush();
      // WebGL syncs may signal only after returning to the browser event loop.
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, 1));
        const status = gl.clientWaitSync(fence, 0, 0);
        if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
          return { renderer, queueCompletionMs: performance.now() - started };
        }
        if (status === gl.WAIT_FAILED || performance.now() - started >= 10_000) {
          throw new Error("GPU command completion failed or exceeded 10 seconds");
        }
      }
    } finally { gl.deleteSync(fence); }
  });
}
