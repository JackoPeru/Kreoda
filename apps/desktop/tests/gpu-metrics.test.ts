// @vitest-environment node
import type { ElectronApplication } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execFileSync: vi.fn() }));
vi.mock("node:child_process", () => ({ execFileSync: mocks.execFileSync }));
import { gpuMemory } from "../e2e/gpu-metrics";

const sample = { adapter: 0, vendorId: 1, deviceId: 2, software: false,
  segmentGroup: "local" as const, status: 0, usageBytes: 1024, budgetBytes: 4096 };
const measuredRow = (pid: number) => JSON.stringify({ pid, samples: [sample] });
const invalidPid = (status = 2, stderr = "OpenProcess failed: 87\r\n") =>
  Object.assign(new Error("GPU helper failed"), { status, stderr });

function appWithMetrics(metrics: number[][]): ElectronApplication {
  const snapshots = [...metrics];
  return { evaluate: vi.fn(async () => snapshots.shift() ?? []) } as unknown as ElectronApplication;
}

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe("gpuMemory process churn", () => {
  it("re-resolves an invalid PID, measures its replacement, and preserves sampled peers", async () => {
    const app = appWithMetrics([[100, 4460], [100, 4477]]);
    mocks.execFileSync.mockImplementation((_executable, args: string[]) => {
      const pid = Number(args[0]);
      if (pid === 4460) throw invalidPid();
      return measuredRow(pid);
    });

    const result = await gpuMemory(app);

    expect(result.available).toBe(true);
    expect(result.processes.map(process => process.pid)).toEqual([100, 4477]);
    expect(app.evaluate).toHaveBeenCalledTimes(2);
  });

  it("reports unavailable with a reason when stale GPU process disappears", async () => {
    const app = appWithMetrics([[4460], []]);
    mocks.execFileSync.mockImplementation(() => { throw invalidPid(); });

    const result = await gpuMemory(app);

    expect(result.available).toBe(false);
    expect(result.processes).toEqual([]);
    expect(result.reason).toMatch(/GPU/i);
    expect(app.evaluate).toHaveBeenCalledTimes(2);
  });

  it("bounds repeated stale PID churn", async () => {
    const app = appWithMetrics([[4460], [4461], [4462]]);
    mocks.execFileSync.mockImplementation(() => { throw invalidPid(); });

    const result = await gpuMemory(app);

    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/GPU/i);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(3);
    expect(app.evaluate).toHaveBeenCalledTimes(3);
  });

  it("bounds Electron metric queries to the sampling deadline", async () => {
    vi.useFakeTimers();
    const app = { evaluate: vi.fn(() => new Promise(() => {})) } as unknown as ElectronApplication;
    const sampling = gpuMemory(app);
    const timedOut = expect(sampling).rejects.toThrow("GPU memory sampling exceeded 5 seconds");

    await vi.advanceTimersByTimeAsync(5_000);
    await timedOut;
  });

  it.each([
    [2, "OpenProcess failed: 5\r\n"],
    [5, "OpenProcess failed: 87\r\n"],
    [2, "Access is denied\r\n"],
  ])("fails closed for unrelated helper error %i: %s", async (status, stderr) => {
    const app = appWithMetrics([[4460]]);
    const failure = invalidPid(status, stderr);
    mocks.execFileSync.mockImplementation(() => { throw failure; });

    await expect(gpuMemory(app)).rejects.toBe(failure);
    expect(app.evaluate).toHaveBeenCalledTimes(1);
  });

  it("fails closed on malformed helper JSON", async () => {
    mocks.execFileSync.mockReturnValue("not JSON");

    await expect(gpuMemory(appWithMetrics([[4460]]))).rejects.toThrow(SyntaxError);
  });

  it("fails closed when helper returns the wrong PID", async () => {
    mocks.execFileSync.mockReturnValue(measuredRow(4477));

    await expect(gpuMemory(appWithMetrics([[4460]]))).rejects.toThrow("GPU probe PID mismatch");
  });

  it("fails closed when the helper binary is missing", async () => {
    const failure = Object.assign(new Error("helper missing"), { code: "ENOENT", status: null, stderr: null });
    mocks.execFileSync.mockImplementation(() => { throw failure; });

    await expect(gpuMemory(appWithMetrics([[4460]]))).rejects.toBe(failure);
  });

  it("fails closed on unexpected helper exits", async () => {
    const failure = invalidPid(3, "CreateDXGIFactory1 failed\r\n");
    mocks.execFileSync.mockImplementation(() => { throw failure; });

    await expect(gpuMemory(appWithMetrics([[4460]]))).rejects.toBe(failure);
  });
});
