import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Workspace } from "../api/workspace.js";
import { findCoreBinary } from "../core/locate.js";
import { checkMeshForPrint, meshStats, PRINT_PROFILES } from "../quality/print.js";
import { AutonomousAgent, extractRequirements } from "../agent/loop.js";
import { ScriptedProvider, type ChatMessage, type ChatProvider } from "../agent/provider.js";
import { specText } from "../spec/catalog.js";

function assertionExample(): string {
  const match = specText("assertions").match(/```kml\s*\n([\s\S]*?)\n```/i);
  assert.ok(match, "spec('assertions') should expose an executable KML example");
  return match[1]!;
}

function cubeMesh(size = 10) {
  const s = size / 2;
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  // Shared corner vertices, outward winding, 12 triangles.
  const corners: [number, number, number][] = [
    [-s, -s, -s], [s, -s, -s], [s, s, -s], [-s, s, -s],
    [-s, -s, s], [s, -s, s], [s, s, s], [-s, s, s],
  ];
  for (const c of corners) {
    positions.push(...c);
    normals.push(c[0] / s, c[1] / s, c[2] / s);
  }
  const quads: [number, number, number, number][] = [
    [4, 5, 6, 7], [1, 0, 3, 2], [5, 1, 2, 6], [0, 4, 7, 3], [5, 4, 0, 1], [3, 7, 6, 2],
  ];
  for (const [a, b, c, d] of quads) indices.push(a, b, c, a, c, d);
  return {
    featureId: "cube", bodyId: "cube", lod: 1, requestId: "t",
    positions: new Float32Array(positions), normals: new Float32Array(normals), indices: new Uint32Array(indices),
    edgeVertices: new Float32Array(0), faces: [], edges: [], volumeMm3: size ** 3,
    bboxMm: [-s, -s, -s, s, s, s] as [number, number, number, number, number, number],
    revision: 0n, curvatureMaxAbsPerMm: null,
  };
}

test("meshStats computes a closed cube volume and manifold topology", () => {
  const stats = meshStats(cubeMesh(10));
  assert.equal(stats.triangles, 12);
  assert.equal(stats.boundaryEdges, 0);
  assert.equal(stats.nonManifoldEdges, 0);
  assert.ok(Math.abs(stats.volumeMm3 - 1000) < 1e-6);
  const body = { id: "cube", name: "cube", mesh: cubeMesh(10), color: [0, 0, 0] as [number, number, number], visible: true };
  const findings = checkMeshForPrint(body, { profile: PRINT_PROFILES["bambu-x1c"]!, material: "pla" });
  assert.ok(findings.some((f) => f.code === "PRINT_MASS_ESTIMATE"));
});

test("meshStats joins split seams by edge and keeps point-touching shells separate", () => {
  const cube = cubeMesh();
  for (const [offsets, expected] of [
    [[[0, 0, 0]], 1],
    [[[0, 0, 0], [20, 0, 0]], 2],
    [[[0, 0, 0], [10, 10, 10]], 2],
  ] as const) {
    const positions = offsets.flatMap(([dx, dy, dz]) => [...cube.indices].flatMap((i) => [
      cube.positions[i * 3]! + dx,
      cube.positions[i * 3 + 1]! + dy,
      cube.positions[i * 3 + 2]! + dz,
    ]));
    const stats = meshStats({
      ...cube,
      positions: new Float32Array(positions),
      normals: new Float32Array(0),
      indices: Uint32Array.from({ length: positions.length / 3 }, (_, i) => i),
    });
    assert.equal(stats.components, expected);
    assert.equal(stats.boundaryEdges, 0);
    assert.equal(stats.nonManifoldEdges, 0);
    assert.equal(stats.degenerateTriangles, 0);
  }
});

test("requirements are extracted with numbers and print intent", () => {
  const reqs = extractRequirements("Make a 100x50x20 bracket with an 8 mm hole, 2 mm walls, printable in PLA");
  assert.ok(reqs.some((r) => r.kind === "dimensions" && JSON.stringify(r.values) === "[100,50,20]"));
  assert.ok(reqs.some((r) => r.kind === "diameter" && r.values?.[0] === 8));
  assert.ok(reqs.some((r) => r.kind === "wall" && r.values?.[0] === 2));
  assert.ok(reqs.some((r) => r.kind === "printable"));
});

test("autonomous loop executes a scripted model call and verifies the task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kreoda-agent-"));
  const w = new Workspace({ projectPath: join(dir, "a.icad"), workDir: dir, coreBinary: findCoreBinary() });
  await w.open();
  const provider = new ScriptedProvider([
    {
      tool: "model",
      args: { script: "kml 1\nunits(mm)\nb = box(20, 20, 20)\nassert valid(b)\nassert width(b) == 20\n", analyze: true },
    },
  ], "FINAL: created 20x20x20 box");
  const agent = new AutonomousAgent({ task: "Create a 20x20x20 box", workspace: w, provider, maxIterations: 3 });
  const result = await agent.run();
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.ok, true, JSON.stringify(result.compliance));
  assert.ok(result.compliance.some((c) => c.requirement.includes("20x20x20") && c.status === "pass"));
  await w.close();
  rmSync(dir, { recursive: true, force: true });
});

test("assertion spec example executes on OCCT and failed assert rolls back", async () => {
  const example = assertionExample();
  const dir = mkdtempSync(join(tmpdir(), "kreoda-agent-assertions-"));
  const w = new Workspace({ projectPath: join(dir, "assertions.icad"), workDir: dir, coreBinary: findCoreBinary() });
  await w.open();
  try {
    const passed = await w.evaluate(example);
    assert.equal(passed.ok, true, JSON.stringify(passed));
    assert.equal(passed.committed, true, JSON.stringify(passed));
    assert.ok(passed.asserts.length >= 5, JSON.stringify(passed.asserts));
    assert.ok(passed.asserts.every((item) => item.ok), JSON.stringify(passed.asserts));

    const failed = await w.evaluate([
      "kml 1",
      "units(mm)",
      "set body.width = 101",
      "assert valid(body)",
      "assert near(width(body), 99, 0.01)",
    ].join("\n"), { incremental: true });
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.error?.code, "KML_ASSERT_FAILED", JSON.stringify(failed));
    assert.ok(failed.asserts.some((item) => !item.ok), JSON.stringify(failed.asserts));
    assert.equal((await w.refresh()).revision, passed.revision, "failed assertion must not advance committed revision");
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripted provider sees compact assertion guidance and discovers assertion topic", async () => {
  const example = assertionExample();
  const dir = mkdtempSync(join(tmpdir(), "kreoda-agent-prompt-"));
  const w = new Workspace({ projectPath: join(dir, "prompt.icad"), workDir: dir, coreBinary: findCoreBinary() });
  await w.open();
  try {
    const scripted = new ScriptedProvider([
      { tool: "spec", args: { topic: "assertions" } },
      { tool: "model", args: { script: example } },
    ]);
    const calls: { messages: ChatMessage[]; tools: unknown[] }[] = [];
    const provider: ChatProvider = {
      id: scripted.id,
      model: scripted.model,
      async chat(messages, tools) {
        calls.push({ messages: [...messages], tools });
        return scripted.chat();
      },
    };
    const result = await new AutonomousAgent({
      task: "Create a 100 × 50 × 20 mm box with exact dimensions and a valid solid",
      workspace: w,
      provider,
      maxIterations: 4,
    }).run();

    const system = calls[0]?.messages.find((message) => message.role === "system")?.content ?? "";
    assert.ok(system.includes(example), "initial system guidance should include the catalog example");
    assert.match(system, /spec.{0,30}assertions/i);
    assert.equal(system.includes("Surface ops:"), false, "full KML reference should stay behind spec topics");
    assert.equal(calls[0]?.tools.length, 5);
    assert.ok(calls[0]?.tools.some((tool) => (tool as { name?: string }).name === "spec"));
    const specResult = calls[1]?.messages.find((message) => message.role === "tool")?.content ?? "";
    assert.match(specResult, /assert valid\(body\)/);
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(result.ok, true, JSON.stringify(result.compliance));
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model warns when an assert-free result is staged, without calling it committed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kreoda-agent-staged-"));
  const w = new Workspace({ projectPath: join(dir, "staged.icad"), workDir: dir, coreBinary: findCoreBinary() });
  await w.open();
  try {
    const provider = new ScriptedProvider([
      { tool: "transaction", args: { action: "begin" } },
      { tool: "model", args: { script: "kml 1\nunits(mm)\nbody = box(10, 10, 10)\n" } },
    ]);
    const result = await new AutonomousAgent({
      task: "Create a 10 × 10 × 10 mm box",
      workspace: w,
      provider,
      maxIterations: 2,
    }).run();
    const modelTool = result.transcript.find((item) => item.role === "tool" && item.content.includes("\"staged\":true"));
    assert.ok(modelTool, JSON.stringify(result.transcript));
    const toolResult = JSON.parse(modelTool.content) as { committed: boolean; staged?: boolean; warnings: string[] };
    assert.equal(toolResult.committed, false);
    assert.equal(toolResult.staged, true);
    assert.ok(toolResult.warnings.some((warning) => /no KML asserts executed/i.test(warning)), JSON.stringify(toolResult));
    assert.ok(toolResult.warnings.some((warning) => /commit still pending/i.test(warning)), JSON.stringify(toolResult));
    assert.notEqual(result.status, "completed");
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
