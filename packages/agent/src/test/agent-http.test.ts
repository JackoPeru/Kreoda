import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Workspace } from "../api/workspace.js";
import { findCoreBinary } from "../core/locate.js";
import { AutonomousAgent } from "../agent/loop.js";
import { OpenAICompatibleProvider } from "../agent/provider.js";

test("OpenAI-compatible HTTP provider drives the autonomous loop end-to-end", async () => {
  let requests = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests++;
      const parsed = JSON.parse(body) as { messages: { role: string; content: string }[] };
      res.setHeader("content-type", "application/json");
      if (!parsed.messages.some((m) => m.role === "tool")) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: "",
              tool_calls: [{
                id: "call_1",
                type: "function",
                function: {
                  name: "model",
                  arguments: JSON.stringify({
                    script: "kml 1\nunits(mm)\nb = box(20, 20, 20)\nassert valid(b)\nassert width(b) == 20\n",
                  }),
                },
              }],
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }));
      } else {
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "FINAL: 20x20x20 box validated." } }],
          usage: { prompt_tokens: 150, completion_tokens: 10, total_tokens: 160 },
        }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const dir = mkdtempSync(join(tmpdir(), "kreoda-http-agent-"));
  const w = new Workspace({ projectPath: join(dir, "a.icad"), workDir: dir, coreBinary: findCoreBinary() });
  await w.open();
  try {
    const provider = new OpenAICompatibleProvider({
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      model: "mock",
      timeoutMs: 20_000,
    });
    const agent = new AutonomousAgent({ task: "Create a 20x20x20 box", workspace: w, provider, maxIterations: 4 });
    const result = await agent.run();
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(result.ok, true, JSON.stringify(result.compliance));
    assert.equal(result.usage.totalTokens, 310);
    assert.ok(result.compliance.some((c) => c.status === "pass"));
    assert.ok(requests >= 2);
  } finally {
    await w.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
