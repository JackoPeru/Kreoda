import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { toolSchemaProxyTokens } from "../spec/catalog.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(testDir, "..", "..");
const cli = resolve(pkgRoot, "bin", "kreoda.mjs");

function startMcp(project: string, workdir: string): { proc: ChildProcessWithoutNullStreams; rl: ReturnType<typeof createInterface>; lines: string[] } {
  const proc = spawn(process.execPath, [cli, "mcp", "--project", project, "--workdir", workdir], { stdio: ["pipe", "pipe", "pipe"] });
  const rl = createInterface({ input: proc.stdout });
  const lines: string[] = [];
  rl.on("line", (l) => lines.push(l));
  return { proc, rl, lines };
}

async function rpc(proc: ChildProcessWithoutNullStreams, lines: string[], message: unknown, timeoutMs = 60000): Promise<any> {
  proc.stdin.write(`${JSON.stringify(message)}\n`);
  const id = (message as { id?: number }).id;
  const start = Date.now();
  for (;;) {
    const found = lines.find((l) => {
      try {
        return JSON.parse(l).id === id;
      } catch {
        return false;
      }
    });
    if (found) {
      lines.splice(lines.indexOf(found), 1);
      return JSON.parse(found);
    }
    if (Date.now() - start > timeoutMs) throw new Error(`MCP timeout waiting for ${id}; stderr/stdout lines: ${lines.length}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("MCP stdio exposes 5 tools under the token target and runs a model", async () => {
  assert.ok(toolSchemaProxyTokens() < 1000, `schema proxy tokens ${toolSchemaProxyTokens()} must be < 1000`);
  const dir = mkdtempSync(join(tmpdir(), "kreoda-mcp-"));
  const project = join(dir, "mcp.icad");
  const { proc, lines } = startMcp(project, dir);
  try {
    const init = await rpc(proc, lines, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    assert.equal(init.result.serverInfo.name, "kreoda");
    const list = await rpc(proc, lines, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(list.result.tools.length, 5);
    const spec = await rpc(proc, lines, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "spec", arguments: { topic: "kml" } } });
    assert.equal(spec.result.isError, false);
    assert.match(spec.result.content[0].text, /KML/);
    const model = await rpc(proc, lines, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "model", arguments: { script: "kml 1\nunits(mm)\nb = box(20, 30, 40)\nassert volume(b) == 24000\n", analyze: true } },
    });
    assert.equal(model.result.isError, false, JSON.stringify(model.result));
    const body = JSON.parse(model.result.content[0].text);
    assert.equal(body.ok, true);
    assert.equal(body.committed, true);
    assert.equal(body.analysis.bodies.length, 1);
    assert.deepEqual(body.analysis.bodies[0].bboxMm, [0, 0, 0, 20, 30, 40]);
    assert.deepEqual(body.analysis.bodies[0].dimensionsMm, [20, 30, 40]);
    assert.equal(body.analysis.bodies[0].valid, true);
    assert.equal(body.analysis.bodies[0].volume, 24000);
    const inspect = await rpc(proc, lines, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "inspect", arguments: { method: "volume" } },
    });
    const vol = JSON.parse(inspect.result.content[0].text);
    assert.ok(Math.abs(vol.volumeMm3 - 24000) < 1e-6);
    const tx = await rpc(proc, lines, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "transaction", arguments: { action: "status" } } });
    assert.equal(JSON.parse(tx.result.content[0].text).revision, 1);
    const features = await rpc(proc, lines, {
      jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "inspect", arguments: { method: "features" } },
    });
    const items = JSON.parse(features.result.content[0].text);
    assert.equal(items[0].id, body.symbols.b.featureId);
    assert.deepEqual(features.result.structuredContent, { items });
  } finally {
    proc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP feature inspect exposes persisted KML labels for in-place edits", async () => {
  const scratch = resolve(pkgRoot, "..", "..", ".codex", "tmp");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "mcp-kml-labels-"));
  const project = join(dir, "labeled.icad");
  let active = startMcp(project, dir);
  const inspectFeatures = async (id: number) => {
    const response = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id, method: "tools/call",
      params: { name: "inspect", arguments: { method: "features" } },
    });
    assert.equal(response.result.isError, false, JSON.stringify(response));
    return JSON.parse(response.result.content[0].text);
  };
  try {
    await rpc(active.proc, active.lines, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    const spec = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "spec", arguments: { topic: "inspect" } },
    });
    const inspectSpec = JSON.parse(spec.result.content[0].text).text;
    assert.match(inspectSpec, /If a row lists h1: model\(\{incremental:true, script:"set h1\.diameter = 10"\}\)\./);
    await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "transaction", arguments: { action: "begin", label: "label-read" } },
    });
    const staged = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 7, method: "tools/call",
      params: {
        name: "model",
        arguments: { script: "kml 1\nunits(mm)\nb = box(60,40,20) |> fillet(edges.vertical, r=2) |> hole(d=8, at=(0,0)) @h1\n", strict: true },
      },
    });
    assert.equal(JSON.parse(staged.result.content[0].text).staged, true);
    assert.ok((await inspectFeatures(8)).find((feature: { id: string; kmlLabels?: string[] }) => feature.id === "b__h1")?.kmlLabels?.includes("h1"));
    await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 9, method: "tools/call",
      params: { name: "transaction", arguments: { action: "rollback" } },
    });
    assert.deepEqual(await inspectFeatures(10), []);

    const seeded = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 11, method: "tools/call",
      params: {
        name: "model",
        arguments: {
          script: "kml 1\nunits(mm)\nb = box(60,40,20) |> fillet(edges.vertical, r=2) |> hole(d=8, at=(0,0)) @h1\nassert valid(b)\nassert diameter(h1) == 8mm\n",
          strict: true,
        },
      },
    });
    assert.equal(seeded.result.isError, false, JSON.stringify(seeded));
    assert.equal(JSON.parse(seeded.result.content[0].text).ok, true);
    const before = await inspectFeatures(12);
    const holeBefore = before.find((feature: { id: string }) => feature.id === "b__h1");
    assert.ok(holeBefore.kmlLabels.includes("h1"));
    const identityBefore = before.map(({ id, type, deps }: { id: string; type: string; deps: string[] }) => ({ id, type, deps }));

    const edit = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 13, method: "tools/call",
      params: { name: "model", arguments: { incremental: true, strict: true, script: "set h1.diameter = 10\nassert diameter(h1) == 10mm\n" } },
    });
    assert.equal(edit.result.isError, false, JSON.stringify(edit));
    assert.equal(JSON.parse(edit.result.content[0].text).ok, true);
    const after = await inspectFeatures(14);
    const holeAfter = after.find((feature: { id: string }) => feature.id === "b__h1");
    assert.ok(holeAfter.kmlLabels.includes("h1"));
    assert.equal(holeAfter.params[0], 10);
    assert.deepEqual(after.map(({ id, type, deps }: { id: string; type: string; deps: string[] }) => ({ id, type, deps })), identityBefore);

    const stopped = new Promise<void>((resolve) => active.proc.once("exit", () => resolve()));
    active.proc.kill();
    await stopped;
    active = startMcp(project, dir);
    await rpc(active.proc, active.lines, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    const reopened = await inspectFeatures(2);
    const reopenedHole = reopened.find((feature: { id: string }) => feature.id === "b__h1");
    assert.ok(reopenedHole.kmlLabels.includes("h1"));
    assert.equal(reopenedHole.params[0], 10);
    assert.deepEqual(reopened.map(({ id, type, deps }: { id: string; type: string; deps: string[] }) => ({ id, type, deps })), identityBefore);
  } finally {
    if (active.proc.exitCode === null) active.proc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP model joins an explicit transaction and stages before commit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kreoda-mcp-tx-"));
  const project = join(dir, "mcp.icad");
  const statePath = `${project}.kmlstate.json`;
  let active = startMcp(project, dir);
  try {
    await rpc(active.proc, active.lines, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    const initial = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "model", arguments: { script: "kml 1\nunits(mm)\nbase = box(10, 10, 10)\nassert height(base) == 10\nassert near(depth(base),10,0.01)\n" } },
    });
    const initialBody = JSON.parse(initial.result.content[0].text);
    assert.equal(initialBody.ok, true, JSON.stringify(initialBody));
    assert.deepEqual(initialBody.asserts.map((a: { value: unknown }) => a.value), [true, true]);
    assert.deepEqual(initialBody.asserts.map((a: object) => Object.hasOwn(a, "comparison")), [false, false]);
    const beforeRevision = initialBody.revision;
    const projectBefore = readFileSync(project);
    assert.equal(existsSync(statePath), false);

    const begin = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "transaction", arguments: { action: "begin", label: "mcp-group" } },
    });
    assert.equal(begin.result.isError, false);

    const staged = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "model", arguments: { script: "kml 1\nunits(mm)\nfirst = box(20, 10, 10)\n" } },
    });
    const stagedBody = JSON.parse(staged.result.content[0].text);
    assert.equal(stagedBody.ok, true, JSON.stringify(stagedBody));
    assert.equal(stagedBody.committed, false);
    assert.equal(stagedBody.staged, true);
    assert.equal(existsSync(project), true);
    assert.deepEqual(readFileSync(project), projectBefore);
    assert.equal(existsSync(statePath), false);

    const second = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "model", arguments: { script: "kml 1\nunits(mm)\nsecond = box(5, 6, 7)\n" } },
    });
    const secondBody = JSON.parse(second.result.content[0].text);
    assert.equal(secondBody.ok, true, JSON.stringify(secondBody));
    assert.equal(secondBody.committed, false);
    assert.equal(secondBody.staged, true);

    const statusBeforeCommit = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "transaction", arguments: { action: "status" } },
    });
    const stagedStatus = JSON.parse(statusBeforeCommit.result.content[0].text);
    assert.equal(stagedStatus.revision, beforeRevision);
    assert.equal(stagedStatus.featureCount, 3);
    assert.equal(stagedStatus.transactionState, "open");
    assert.deepEqual(readFileSync(project), projectBefore);
    assert.equal(existsSync(statePath), false);

    const forbiddenExport = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "export", arguments: { format: "stl", path: "forbidden.stl" } },
    });
    assert.equal(forbiddenExport.result.isError, true);
    assert.match(forbiddenExport.result.content[0].text, /ARTIFACT_IN_TRANSACTION/);
    assert.equal(existsSync(join(dir, "forbidden.stl")), false);
    const forbiddenCheckpoint = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 8, method: "tools/call",
      params: { name: "transaction", arguments: { action: "checkpoint" } },
    });
    assert.equal(forbiddenCheckpoint.result.isError, true);
    assert.match(forbiddenCheckpoint.result.content[0].text, /ARTIFACT_IN_TRANSACTION/);

    const invalidDraft = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 9, method: "tools/call",
      params: { name: "model", arguments: { script: "kml 1\nunits(mm)\ninvalid = unknown_op(1)\n" } },
    });
    const invalidBody = JSON.parse(invalidDraft.result.content[0].text);
    assert.equal(invalidBody.ok, false);
    assert.equal(typeof invalidBody.error.code, "string");

    const projectSwitch = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 10, method: "tools/call",
      params: { name: "model", arguments: { project: "other.icad", script: "kml 1\nunits(mm)\nx = box(1, 1, 1)\n" } },
    });
    assert.equal(projectSwitch.result.isError, true, JSON.stringify(projectSwitch));
    assert.match(projectSwitch.result.content[0].text, /TRANSACTION_OPEN/);

    const commit = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 12, method: "tools/call",
      params: { name: "transaction", arguments: { action: "commit" } },
    });
    assert.equal(commit.result.isError, false);
    const status = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 11, method: "tools/call",
      params: { name: "transaction", arguments: { action: "status" } },
    });
    assert.equal(JSON.parse(status.result.content[0].text).revision, beforeRevision + 1);
    assert.equal(JSON.parse(status.result.content[0].text).featureCount, 3);

    const undo = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 13, method: "tools/call",
      params: { name: "transaction", arguments: { action: "undo" } },
    });
    assert.equal(undo.result.isError, false, JSON.stringify(undo));
    const undone = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 14, method: "tools/call",
      params: { name: "transaction", arguments: { action: "status" } },
    });
    assert.equal(JSON.parse(undone.result.content[0].text).featureCount, 1);
    const redo = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 15, method: "tools/call",
      params: { name: "transaction", arguments: { action: "redo" } },
    });
    assert.equal(redo.result.isError, false, JSON.stringify(redo));

    await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 16, method: "tools/call",
      params: { name: "transaction", arguments: { action: "begin", label: "blocked-output" } },
    });
    const blockedOutput = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 17, method: "tools/call",
      params: { name: "model", arguments: { script: "kml 1\nunits(mm)\nblocked = box(3, 4, 5)\nrender(blocked, path=\"forbidden.png\")\n" } },
    });
    const blockedBody = JSON.parse(blockedOutput.result.content[0].text);
    assert.equal(blockedBody.ok, false);
    assert.equal(blockedBody.error.code, "KML_OUTPUT_IN_TRANSACTION");
    assert.equal(existsSync(join(dir, "forbidden.png")), false);
    const outputRollback = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 18, method: "tools/call",
      params: { name: "transaction", arguments: { action: "status" } },
    });
    assert.equal(JSON.parse(outputRollback.result.content[0].text).transactionId, null);
    assert.equal(JSON.parse(outputRollback.result.content[0].text).featureCount, 3);

    const stopped = new Promise<void>((resolve) => active.proc.once("exit", () => resolve()));
    active.proc.kill();
    await stopped;
    active = startMcp(project, dir);
    await rpc(active.proc, active.lines, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    const reopened = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "transaction", arguments: { action: "status" } },
    });
    const beforeFailedTransaction = JSON.parse(reopened.result.content[0].text);
    assert.equal(beforeFailedTransaction.transactionId, null);
    assert.equal(beforeFailedTransaction.featureCount, 3);
    const failureProjectBefore = readFileSync(project);
    const failureStateBefore = existsSync(statePath) ? readFileSync(statePath) : null;

    await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "transaction", arguments: { action: "begin", label: "failed-assert" } },
    });
    const preFailureStage = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "model", arguments: { script: "kml 1\nunits(mm)\npending = box(6, 6, 6)\n" } },
    });
    assert.equal(JSON.parse(preFailureStage.result.content[0].text).staged, true);
    const failed = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "model", arguments: { script: "kml 1\nunits(mm)\nbad = box(60,40,20)\nassert near(height(bad),40,0.01)\nassert depth(bad)==20\nassert depth(bad)<20\nassert 1 == \"1\"\nassert (depth(bad) == 20) and (height(bad) == 40)\nfn near(a,b,tol) {\n  return false\n}\nassert near(height(bad),40,0.01)\n" } },
    });
    const failedBody = JSON.parse(failed.result.content[0].text);
    assert.equal(failedBody.ok, false);
    assert.equal(failedBody.error.code, "KML_ASSERT_FAILED");
    assert.equal(failedBody.revision, beforeFailedTransaction.revision);
    const expectedComparisons = [
      { operator: "near", actual: 20, expected: 40, tolerance: 0.01 },
      { operator: "==", left: 40, right: 20, tolerance: 4e-8 },
      { operator: "<", left: 40, right: 20 },
      null,
      null,
      null,
    ];
    assert.deepEqual(failedBody.asserts.map((a: { comparison?: unknown }) => a.comparison ?? null), expectedComparisons);
    assert.deepEqual(failedBody.error.detail.map((a: { comparison?: unknown }) => a.comparison ?? null), expectedComparisons);
    const rolledBack = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "transaction", arguments: { action: "status" } },
    });
    const rollbackStatus = JSON.parse(rolledBack.result.content[0].text);
    assert.equal(rollbackStatus.transactionId, null);
    assert.equal(rollbackStatus.featureCount, 3);
    assert.equal(rollbackStatus.revision, beforeFailedTransaction.revision);
    assert.deepEqual(readFileSync(project), failureProjectBefore);
    assert.equal(existsSync(statePath), failureStateBefore !== null);
    if (failureStateBefore) assert.deepEqual(readFileSync(statePath), failureStateBefore);
    const beginAgain = await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "transaction", arguments: { action: "begin", label: "after-failure" } },
    });
    assert.equal(beginAgain.result.isError, false);
    await rpc(active.proc, active.lines, {
      jsonrpc: "2.0", id: 8, method: "tools/call",
      params: { name: "transaction", arguments: { action: "rollback" } },
    });

    const pipeline = [
      { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "transaction", arguments: { action: "begin", label: "pipeline" } } },
      { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "model", arguments: { script: "kml 1\nunits(mm)\nlast = box(2, 3, 4)\n" } } },
      { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "inspect", arguments: { method: "summary" } } },
      { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "transaction", arguments: { action: "commit" } } },
    ];
    for (const request of pipeline) active.proc.stdin.write(`${JSON.stringify(request)}\n`);
    const closed = new Promise<void>((resolve) => active.proc.once("exit", () => resolve()));
    active.proc.stdin.end();
    const deadline = Date.now() + 60000;
    while (active.lines.length < pipeline.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(active.lines.length, pipeline.length, `pipelined responses: ${active.lines.length}`);
    const responses = active.lines.map((line) => JSON.parse(line));
    assert.deepEqual(responses.map((response) => response.id), pipeline.map((request) => request.id));
    const pipelineModel = JSON.parse(responses[1].result.content[0].text);
    assert.equal(pipelineModel.committed, false);
    assert.equal(pipelineModel.staged, true);
    assert.equal(JSON.parse(responses[2].result.content[0].text).featureCount, 4);
    assert.equal(responses[3].result.isError, false);
    await closed;
  } finally {
    if (active.proc.exitCode === null) active.proc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
