import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
    const inspect = await rpc(proc, lines, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "inspect", arguments: { method: "volume" } },
    });
    const vol = JSON.parse(inspect.result.content[0].text);
    assert.ok(Math.abs(vol.volumeMm3 - 24000) < 1e-6);
    const tx = await rpc(proc, lines, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "transaction", arguments: { action: "status" } } });
    assert.equal(JSON.parse(tx.result.content[0].text).revision, 1);
  } finally {
    proc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
