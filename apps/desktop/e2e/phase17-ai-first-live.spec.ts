import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, type ElectronApplication } from "@playwright/test";
import { HERE, boot, hideForBackgroundE2E, snapOf, type Snapshot } from "./helpers";
import { SessionClient } from "./ws-test-client";

type JsonRpcReply = {
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number };
};

type ToolReply = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: { type?: string; text?: string }[];
};

type PendingCall = {
  resolve: (reply: JsonRpcReply) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function startMcp(
  cliPath: string,
  workDir: string,
  relay?: { url: string; deviceId: string; credential: string },
) {
  const env = { ...process.env };
  delete env["KREODA_MCP_PROJECT"];
  delete env["KREODA_RELAY_DEVICE_ID"];
  delete env["KREODA_RELAY_CREDENTIAL"];
  if (relay) {
    env["KREODA_RELAY_DEVICE_ID"] = relay.deviceId;
    env["KREODA_RELAY_CREDENTIAL"] = relay.credential;
  }

  const child = spawn(
    process.execPath,
    [
      cliPath,
      "mcp",
      ...(relay ? ["--relay", relay.url] : []),
      "--workdir",
      workDir,
    ],
    {
      cwd: path.resolve(HERE, "../../.."),
      env,
      stdio: "pipe",
      windowsHide: true,
    },
  ) as ChildProcessWithoutNullStreams;
  const reader = createInterface({ input: child.stdout });
  child.stderr.resume();
  const pending = new Map<number, PendingCall>();
  let sequence = 0;

  const rejectPending = (message: string) => {
    for (const [id, call] of pending) {
      clearTimeout(call.timer);
      call.reject(new Error(message));
      pending.delete(id);
    }
  };

  reader.on("line", (line) => {
    let reply: JsonRpcReply;
    try {
      reply = JSON.parse(line) as JsonRpcReply;
    } catch {
      rejectPending("MCP process emitted an invalid JSON-RPC response");
      return;
    }
    if (typeof reply.id !== "number") return;
    const call = pending.get(reply.id);
    if (!call) return;
    pending.delete(reply.id);
    clearTimeout(call.timer);
    if (reply.error) call.reject(new Error(`MCP JSON-RPC error ${reply.error.code ?? "unknown"}`));
    else call.resolve(reply);
  });
  child.once("error", () => rejectPending("MCP process failed to start"));
  child.once("close", () => rejectPending("MCP process exited before responding"));

  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<JsonRpcReply>((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, 60_000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const notify = (method: string) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  };

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await request("tools/call", { name, arguments: args });
    return reply.result as ToolReply;
  };

  const close = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const exited = new Promise<boolean>((resolve) => child.once("close", () => resolve(true)));
    const graceful = await Promise.race([
      exited,
      new Promise<boolean>((resolve) => {
        timeout = setTimeout(() => resolve(false), 5000);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    if (!graceful && child.exitCode === null) child.kill();
    reader.close();
  };

  return {
    request,
    notify,
    callTool,
    close,
    async initialize() {
      const reply = await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "kreoda-phase17-live", version: "0.1.0" },
      });
      expect(reply.result).toMatchObject({ protocolVersion: "2025-06-18" });
      notify("notifications/initialized");
    },
  };
}

function featureIds(snapshot: Record<string, unknown>): string[] {
  return ((snapshot["features"] ?? []) as { featureId: string }[])
    .map((feature) => feature.featureId)
    .sort();
}

function desktopBodies(snapshot: Snapshot) {
  return snapshot.bodies.map((body) => ({
    id: body.id,
    volumeMm3: body.volumeMm3,
    faces: body.faces,
    triangles: body.triangles,
  }));
}

test("Phase 17: authenticated MCP co-edits Desktop through staged commit, undo, and assertion rollback", async () => {
  test.setTimeout(240_000);
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "kreoda-phase17-live-"));
  const profile = path.join(tempRoot, "electron-profile");
  const recovery = path.join(tempRoot, "recovery");
  const workDir = path.join(tempRoot, "mcp-workdir");
  await Promise.all([mkdir(profile), mkdir(recovery), mkdir(workDir)]);

  const cliPath = path.resolve(HERE, "../../../packages/agent/bin/kreoda.mjs");
  const projectPath = path.join(workDir, "model.icad");
  let app: ElectronApplication | undefined;
  let observer: SessionClient | undefined;
  let mcp: ReturnType<typeof startMcp> | undefined;
  const clients: SessionClient[] = [];

  try {
    // Seed a real KML project, then open its ICAD archive in Desktop.
    const seedMcp = startMcp(cliPath, workDir);
    await seedMcp.initialize();
    const seeded = await seedMcp.callTool("model", {
      script: "seed = box(100, 60, 10)\nassert near(volume(seed), 60000, 0.01)",
    });
    expect(seeded.isError).toBe(false);
    expect(seeded.structuredContent).toMatchObject({ ok: true, committed: true });
    await seedMcp.close();

    const { app: desktop, window } = await boot(
      {
        KREODA_BACKGROUND_TEST: "1",
        KREODA_RECOVERY_DIR: recovery,
        KREODA_SESSION_PORT: "",
        KREODA_SESSION_TOKEN: "",
      },
      [`--user-data-dir=${profile}`],
    );
    app = desktop;
    await hideForBackgroundE2E(app);
    await window.evaluate((file) =>
      (window as unknown as {
        __kreoda_test: { openIcad(path: string): Promise<unknown> };
      }).__kreoda_test.openIcad(file), projectPath);
    const opened = await snapOf(window);
    expect(opened.bodies).toHaveLength(1);
    expect(opened.bodies[0]!.volumeMm3).toBeCloseTo(60_000, 3);

    await window.evaluate(async () => {
      await globalThis.window.kreoda.sessionDisable();
      const enabled = await globalThis.window.kreoda.sessionEnable("127.0.0.1", 0);
      if (!enabled.listener) throw new Error("isolated session listener did not start");
    });
    const listener = await window.evaluate(() => globalThis.window.kreoda.sessionConnectionStatus());
    expect(listener.listener?.host).toBe("127.0.0.1");
    expect(listener.listener?.port).toBeGreaterThan(0);
    const url = `ws://127.0.0.1:${listener.listener!.port}`;

    // Pair twice through Desktop's production pairing flow. One identity is
    // handed to MCP through its environment; the observer stays on WebSocket.
    const mcpPairing = await window.evaluate(() => globalThis.window.kreoda.sessionPair());
    const mcpBootstrap = new SessionClient();
    clients.push(mcpBootstrap);
    const mcpIdentity = await mcpBootstrap.pair(url, mcpPairing.token);
    mcpBootstrap.closeRaw();

    const observerPairing = await window.evaluate(() => globalThis.window.kreoda.sessionPair());
    observer = new SessionClient();
    clients.push(observer);
    const observerIdentity = await observer.pair(url, observerPairing.token);
    expect(observerIdentity.deviceId).not.toBe(mcpIdentity.deviceId);
    expect((await observer.call("snapshot"))["revision"]).toBe(opened.revision);

    mcp = startMcp(cliPath, workDir, {
      url,
      deviceId: mcpIdentity.deviceId,
      credential: mcpIdentity.credential,
    });
    await mcp.initialize();
    const tools = await mcp.request("tools/list");
    expect((tools.result as { tools: { name: string }[] }).tools.map((tool) => tool.name))
      .toEqual(expect.arrayContaining(["model", "transaction"]));

    const connected = (await observer.call("getSessionInfo"))["result"] as {
      connectedClients: { clientId: string }[];
    };
    expect(connected.connectedClients.map((client) => client.clientId)).toContain("desktop");
    expect(connected.connectedClients.length).toBeGreaterThanOrEqual(3);

    // Incrementally edit KML-owned feature in the opened document.
    const seedId = (seeded.structuredContent!["symbols"] as Record<string, { featureId: string }>)["seed"]!.featureId;
    const edit = await mcp.callTool("model", {
      script: `seed = feature(${JSON.stringify(seedId)})\nset seed.width = 120\nassert near(volume(seed), 72000, 0.01)`,
      incremental: true,
      save: false,
    });
    expect(edit.isError).toBe(false);
    expect(edit.structuredContent).toMatchObject({ ok: true, committed: true });
    const editedRevision = edit.structuredContent!["revision"] as number;
    await observer.waitDelta(editedRevision);
    await expect.poll(async () => (await snapOf(window)).bodies[0]?.volumeMm3).toBeCloseTo(72_000, 3);
    expect(observer.deltas()).toHaveLength(1);
    expect(featureIds(await observer.call("snapshot"))).toContain(seedId);

    const baseline = await snapOf(window);
    const peerBaseline = await observer.call("snapshot");
    const baselineIds = featureIds(peerBaseline);
    const baselineDeltaCount = observer.deltas().length;
    expect(peerBaseline["revision"]).toBe(baseline.revision);
    expect(baseline.bodies).toHaveLength(1);

    const begin = await mcp.callTool("transaction", { action: "begin", label: "phase17-live-coedit" });
    expect(begin.isError).toBe(false);
    const transaction = begin.structuredContent!;
    expect(transaction["revision"]).toBe(baseline.revision);

    const first = await mcp.callTool("model", {
      script: "first = box(10, 10, 10)\nassert near(volume(first), 1000, 0.01)",
      save: false,
    });
    expect(first.isError).toBe(false);
    expect(first.structuredContent).toMatchObject({ ok: true, committed: false, staged: true });
    const afterFirst = await mcp.callTool("transaction", { action: "status" });
    expect(afterFirst.structuredContent).toMatchObject({ transactionState: "open", featureCount: 2 });
    expect((await snapOf(window)).revision).toBe(baseline.revision);
    expect(desktopBodies(await snapOf(window))).toEqual(desktopBodies(baseline));
    expect(observer.deltas()).toHaveLength(baselineDeltaCount);
    await expect(observer.call("snapshot")).rejects.toThrow(/BUSY|owns an active transaction/i);

    const second = await mcp.callTool("model", {
      script: "second = box(20, 10, 10)\nassert near(volume(second), 2000, 0.01)",
      save: false,
    });
    expect(second.isError).toBe(false);
    expect(second.structuredContent).toMatchObject({ ok: true, committed: false, staged: true });
    const afterSecond = await mcp.callTool("transaction", { action: "status" });
    expect(afterSecond.structuredContent).toMatchObject({ transactionState: "open", featureCount: 3 });
    expect((await snapOf(window)).revision).toBe(baseline.revision);
    expect(desktopBodies(await snapOf(window))).toEqual(desktopBodies(baseline));
    expect(observer.deltas()).toHaveLength(baselineDeltaCount);
    await expect(observer.call("snapshot")).rejects.toThrow(/BUSY|owns an active transaction/i);

    const firstId = (first.structuredContent!["symbols"] as Record<string, { featureId: string }>)["first"]!.featureId;
    const secondId = (second.structuredContent!["symbols"] as Record<string, { featureId: string }>)["second"]!.featureId;
    const commit = await mcp.callTool("transaction", { action: "commit" });
    expect(commit.isError).toBe(false);
    const committedRevision = commit.structuredContent!["revision"] as number;
    expect(committedRevision).toBe(baseline.revision + 1);
    const delta = await observer.waitDelta(committedRevision);
    expect(delta.revision).toBe(committedRevision);
    expect(observer.deltas()).toHaveLength(baselineDeltaCount + 1);
    await expect.poll(async () => (await snapOf(window)).bodies.length).toBe(3);
    const committedDesktop = await snapOf(window);
    expect(committedDesktop.revision).toBe(committedRevision);
    expect(committedDesktop.bodies.find((body) => body.id === firstId)?.volumeMm3).toBeCloseTo(1000, 3);
    expect(committedDesktop.bodies.find((body) => body.id === secondId)?.volumeMm3).toBeCloseTo(2000, 3);
    const committedPeer = await observer.call("snapshot");
    expect(committedPeer["revision"]).toBe(committedRevision);
    expect(featureIds(committedPeer)).toEqual([...baselineIds, firstId, secondId].sort());

    // One Desktop Undo must remove both staged KML features as one history step.
    const undoButton = window.getByRole("button", { name: "Undo", exact: true });
    await expect(undoButton).toBeEnabled();
    await undoButton.click();
    await expect.poll(async () => (await snapOf(window)).bodies.length).toBe(1);
    const undone = await snapOf(window);
    expect(undone.bodies[0]?.volumeMm3).toBeCloseTo(72_000, 3);
    const undoDelta = await observer.waitDelta(committedRevision + 1);
    expect(undoDelta.revision).toBe(committedRevision + 1);
    expect(undoDelta).toMatchObject({ originClientId: "desktop" });
    expect(observer.deltas()).toHaveLength(baselineDeltaCount + 2);
    const afterUndoPeer = await observer.call("snapshot");
    expect(afterUndoPeer["revision"]).toBe(undone.revision);
    expect(featureIds(afterUndoPeer)).toEqual(baselineIds);

    // A deliberately false mandatory assert must roll back staged geometry.
    const beforeFailure = await snapOf(window);
    const peerBeforeFailure = await observer.call("snapshot");
    const rollbackBegin = await mcp.callTool("transaction", { action: "begin", label: "phase17-assert-rollback" });
    expect(rollbackBegin.isError).toBe(false);
    const failed = await mcp.callTool("model", {
      script: "rolled = box(7, 8, 9)\nassert volume(rolled) == 1",
      save: false,
    });
    expect(failed.isError).toBe(false);
    expect(failed.structuredContent).toMatchObject({
      ok: false,
      committed: false,
      error: { code: "KML_ASSERT_FAILED" },
    });
    const afterFailureStatus = await mcp.callTool("transaction", { action: "status" });
    expect(afterFailureStatus.structuredContent).toMatchObject({ transactionId: null, transactionState: null });
    const afterFailure = await snapOf(window);
    expect(afterFailure.revision).toBe(beforeFailure.revision);
    expect(afterFailure.bodies).toEqual(beforeFailure.bodies);
    const peerAfterFailure = await observer.call("snapshot");
    expect(peerAfterFailure["revision"]).toBe(peerBeforeFailure["revision"]);
    expect(peerAfterFailure["features"]).toEqual(peerBeforeFailure["features"]);
    expect(observer.deltas()).toHaveLength(baselineDeltaCount + 2);

    const visible = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some((window) => window.isVisible()),
    );
    expect(visible).toBe(false);
  } finally {
    await mcp?.close();
    for (const client of clients) client.closeRaw();
    await app?.close().catch(() => undefined);
    await rm(tempRoot, { recursive: true, force: true });
  }
});
