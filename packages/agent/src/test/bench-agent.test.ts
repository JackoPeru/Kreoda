import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { ScriptedProvider, type ChatMessage } from "../agent/provider.js";
import { calculateAgentPassMetrics, runAgentBench, validateAgentBenchInteger } from "../bench/run.js";
import type { BenchTask } from "../bench/tasks.js";

const task: BenchTask = {
  id: "harness-dimension-gate",
  title: "Generic valid box with declared benchmark dimensions",
  category: "test",
  difficulty: "easy",
  prompt: "Create any small valid box using convenient dimensions.",
  source: "kml 1\nunits(mm)\nb = box(20, 10, 5)\nassert valid(b)",
  checks: [{ kind: "bbox", value: [20, 10, 5], tol: 0.01 }],
};

class AttemptScriptedProvider extends ScriptedProvider {
  private readonly completedProjects = new Set<string>();

  override async chat(messages?: ChatMessage[]) {
    const user = messages?.find((message) => message.role === "user")?.content ?? "";
    const project = /PROJECT: (.+?) · revision/.exec(user)?.[1] ?? user;
    if (this.completedProjects.has(project)) return { content: "FINAL", toolCalls: [] };
    this.completedProjects.add(project);
    return super.chat();
  }
}

class TimeoutFirstProvider extends AttemptScriptedProvider {
  private timedOut = false;

  override async chat(messages?: ChatMessage[]) {
    if (!this.timedOut) {
      this.timedOut = true;
      throw new Error("timeout on attempt 1");
    }
    return super.chat(messages);
  }
}

function outDir(t: test.TestContext): string {
  const parent = resolve(process.cwd(), ".codex/tmp");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "bench-agent-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("agent gate rejects valid but dimensionally nonconforming geometry across attempts", async (t) => {
  const report = await runAgentBench({
    provider: new AttemptScriptedProvider([
      { tool: "model", args: { script: "kml 1\nunits(mm)\nb = box(10, 10, 10)\nassert valid(b)" } },
      { tool: "model", args: { script: "kml 1\nunits(mm)\nb = box(20, 10, 5)\nassert valid(b)" } },
    ]),
    tasks: [task],
    attempts: 3,
    outDir: outDir(t),
    coreBinary: process.env["KREODA_CORE"],
  });

  assert.equal(report.tasks[0]?.finalPass, true);
  assert.equal(report.tasks[0]?.passAt1, false);
  assert.equal(report.tasks[0]?.basePass, true);
  assert.equal(report.tasks[0]?.attempts?.[0]?.agentOk, true);
  assert.equal(report.tasks[0]?.attempts?.[0]?.complete, true);
  assert.equal(report.tasks[0]?.attempts?.[0]?.checks.find((check) => check.name === "expect-bbox")?.ok, false);
  assert.equal(report.tasks[0]?.attempts?.[1]?.finalPass, true);
  assert.equal(report.tasks[0]?.attempts?.length, 2);
  assert.equal(report.summary.passAt1?.measured, false);
  assert.equal(report.summary.passAt3?.measured, false);
});

const editTask: BenchTask = {
  id: "harness-incremental-edit",
  title: "Incremental width change",
  category: "incremental",
  difficulty: "easy",
  prompt: "Set the existing box width to 20 mm, preserving other parameters.",
  source: "kml 1\nunits(mm)\nb = box(10, 8, 2)\nassert valid(b)\nassert width(b) == 10",
  edit: { source: "set b.width = 20\nassert width(b) == 20", expect: [{ kind: "bbox", value: [20, 8, 2], tol: 0.01 }], expectSymbol: "b" },
  checks: [{ kind: "bbox", value: [10, 8, 2], tol: 0.01 }],
};

test("incremental edit gate seeds baseline and requires stable feature identity", async (t) => {
  const report = await runAgentBench({
    provider: new AttemptScriptedProvider([
      { tool: "model", args: { incremental: true, script: "set b.width = 21\nassert width(b) == 21" } },
      { tool: "model", args: { incremental: true, script: "set b.width = 20\nassert width(b) == 20" } },
    ]),
    tasks: [editTask],
    attempts: 3,
    outDir: outDir(t),
    coreBinary: process.env["KREODA_CORE"],
  });

  const attempts = report.tasks[0]?.attempts ?? [];
  assert.equal(attempts[0]?.phases.seed?.ok, true);
  assert.equal(attempts[0]?.checks.find((check) => check.name === "expect-bbox")?.ok, false);
  assert.equal(attempts[0]?.checks.find((check) => check.name === "edit-incremental-identity")?.ok, true);
  assert.equal(attempts[1]?.checks.find((check) => check.name === "expect-bbox")?.ok, true);
  assert.equal(attempts[1]?.checks.find((check) => check.name === "edit-incremental-identity")?.ok, true);
  assert.equal(attempts[1]?.finalPass, true);
});

const exportTask: BenchTask = {
  id: "harness-export-roundtrip",
  title: "Verified STL export",
  category: "interop",
  difficulty: "easy",
  prompt: "Create a 20 × 10 × 5 mm box and export it as a verified STL.",
  source: "kml 1\nunits(mm)\nb = box(20, 10, 5)\nassert valid(b)\nexport(b, \"part.stl\")",
  export: { format: "stl", verify: true },
  checks: [{ kind: "bbox", value: [20, 10, 5], tol: 0.01 }, { kind: "exportRoundTrip", value: 1 }],
};

test("export gate needs an agent artifact and independently verifies its round-trip", async (t) => {
  const report = await runAgentBench({
    provider: new AttemptScriptedProvider([
      { tool: "model", args: { script: "kml 1\nunits(mm)\nb = box(20, 10, 5)\nassert valid(b)" } },
      { tool: "model", args: { script: "kml 1\nunits(mm)\nb = box(20, 10, 5)\nassert valid(b)\nexport(b, \"part.stl\")" } },
    ]),
    tasks: [exportTask],
    attempts: 3,
    outDir: outDir(t),
    coreBinary: process.env["KREODA_CORE"],
  });

  const attempts = report.tasks[0]?.attempts ?? [];
  const missingExport = attempts[0]?.checks.find((check) => check.name === "expect-exportRoundTrip");
  const verifiedExport = attempts[1]?.checks.find((check) => check.name === "expect-exportRoundTrip");
  assert.equal(missingExport?.ok, false);
  assert.match(missingExport?.detail ?? "", /unverified/);
  assert.equal(verifiedExport?.ok, true);
  assert.match(verifiedExport?.detail ?? "", /independent verification/);
});

test("agent metrics use attempt ordinals and leave unresolved first window unscored", () => {
  const attempts = [
    [
      { attempt: 1, complete: false, finalPass: false },
      { attempt: 2, complete: true, finalPass: true },
    ],
    [1, 2, 3, 4].map((attempt) => ({ attempt, complete: true, finalPass: false })),
    [
      { attempt: 1, complete: true, finalPass: false },
      { attempt: 2, complete: false, finalPass: false },
      { attempt: 3, complete: false, finalPass: false },
      { attempt: 4, complete: false, finalPass: false },
    ],
    [
      { attempt: 1, complete: false, finalPass: false },
      { attempt: 2, complete: true, finalPass: false },
      { attempt: 3, complete: true, finalPass: false },
      { attempt: 4, complete: false, finalPass: false },
    ],
    [
      { attempt: 1, complete: true, finalPass: false },
      { attempt: 2, complete: true, finalPass: false },
      { attempt: 3, complete: true, finalPass: false },
      { attempt: 4, complete: true, finalPass: true },
    ],
  ];
  const metrics = calculateAgentPassMetrics(attempts, 4, true);

  assert.deepEqual(metrics.passAt1, { measured: true, passed: 0, eligible: 3, passRate: 0 });
  assert.deepEqual(metrics.passAt3, { measured: true, passed: 1, eligible: 3, passRate: 1 / 3 });
  assert.equal(calculateAgentPassMetrics(attempts, 2, true).passAt3.measured, false);
  assert.equal(calculateAgentPassMetrics(attempts, 3, false).passAt1.passRate, null);
});

test("final success uses its own resolved population across configured budget", () => {
  const attempts = [
    [
      { attempt: 1, complete: false, finalPass: false },
      { attempt: 2, complete: true, finalPass: true },
    ],
    [
      { attempt: 1, complete: true, finalPass: false },
      { attempt: 2, complete: true, finalPass: false },
    ],
    [
      { attempt: 1, complete: true, finalPass: false },
      { attempt: 2, complete: false, finalPass: false },
    ],
  ];
  const metrics = calculateAgentPassMetrics(attempts, 2, true);

  assert.deepEqual((metrics as unknown as { finalSuccess: unknown }).finalSuccess, { measured: true, passed: 1, eligible: 2, passRate: 0.5 });
});

test("Pass@3 is unresolved when first-three window has no success and an incomplete attempt", () => {
  const metrics = calculateAgentPassMetrics([[
    { attempt: 1, complete: false, finalPass: false },
    { attempt: 2, complete: true, finalPass: false },
    { attempt: 3, complete: true, finalPass: false },
  ]], 3, true);

  assert.deepEqual(metrics.passAt3, { measured: false, passed: 0, eligible: 0, passRate: null, reason: "no eligible tasks with three scored attempts" });
});

test("timeout on attempt 1 does not shift attempt 2 success into task Pass@1", async (t) => {
  const artifacts = outDir(t);
  const report = await runAgentBench({
    provider: new TimeoutFirstProvider([
      { tool: "model", args: { script: "kml 1\nunits(mm)\nb = box(20, 10, 5)\nassert valid(b)" } },
    ]),
    tasks: [task],
    attempts: 3,
    outDir: artifacts,
    coreBinary: process.env["KREODA_CORE"],
  });

  assert.equal(report.tasks[0]?.attempts?.[0]?.status, "provider_error");
  assert.equal(report.tasks[0]?.attempts?.[1]?.finalPass, true);
  assert.equal(report.tasks[0]?.finalPass, true);
  assert.equal(report.tasks[0]?.passAt1, undefined);
  assert.equal(report.summary.passAt1?.measured, false);
  assert.equal(report.summary.finalSuccess?.measured, false);
  assert.match(readFileSync(join(artifacts, "results.md"), "utf8"), /\| PASS · Pass@1 unmeasured \|/);
});

test("missing provider is BLOCKED with unmeasured agent rates", async (t) => {
  const report = await runAgentBench({ tasks: [task], attempts: 3, outDir: outDir(t) });

  assert.equal(report.tasks[0]?.error, "BLOCKED_NO_PROVIDER");
  assert.equal(report.summary.passRate, null);
  assert.equal(report.summary.passAt1?.measured, false);
  assert.equal(report.summary.passAt1?.passRate, null);
  assert.equal(report.summary.passAt3?.measured, false);
  assert.match(report.notes.join("\n"), /BLOCKED/);
});

test("agent budget flags accept positive safe integers only", () => {
  assert.equal(validateAgentBenchInteger(undefined, "attempts"), 1);
  assert.equal(validateAgentBenchInteger("2", "attempts"), 2);
  assert.equal(validateAgentBenchInteger("64", "max-iterations"), 64);
  assert.equal(validateAgentBenchInteger(4, "attempts"), 4);
  for (const value of [Number.NaN, 1.5, 0, Infinity, "2.0", "1e2", true]) {
    assert.throws(() => validateAgentBenchInteger(value, "attempts"), /positive safe integer/);
  }
});
