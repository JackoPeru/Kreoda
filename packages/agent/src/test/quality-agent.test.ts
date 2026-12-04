import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Workspace } from "../api/workspace.js";
import { findCoreBinary } from "../core/locate.js";
import { checkMeshForPrint, meshStats, PRINT_PROFILES } from "../quality/print.js";
import { AutonomousAgent, extractRequirements } from "../agent/loop.js";
import { ScriptedProvider } from "../agent/provider.js";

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
