import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { resolveWorkspacePath } from "../api/workspace-path.js";
import type { CoreSession, Snapshot } from "../core/session.js";
import type { MeshData } from "../core/flatbuffers.js";
import { KmlRuntime, KmlRuntimeError, type Value } from "../kml/runtime.js";
import type { KmlProgram, Statement } from "../kml/syntax.js";
import { renderToFiles, type RenderRequestOptions } from "../render/service.js";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

function fixture(t: TestContext) {
  const root = mkdtempSync(join(repoRoot, ".tmp-output-paths-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  mkdirSync(workspace);
  mkdirSync(outside);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { workspace, outside };
}

function renderSession(): CoreSession {
  const snapshot = {
    features: [{ featureId: "body", type: "Box", bodyTip: true, bodyVisible: true }],
  } as unknown as Snapshot;
  const mesh = {
    featureId: "body",
    bodyId: "body",
    lod: 2,
    requestId: "test",
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array(9),
    indices: new Uint32Array([0, 1, 2]),
    edgeVertices: new Float32Array(),
    faces: [],
    edges: [],
    volumeMm3: 1,
    bboxMm: [0, 0, 0, 1, 1, 1] as [number, number, number, number, number, number],
    revision: 1n,
    curvatureMaxAbsPerMm: null,
  } satisfies MeshData;
  return {
    snapshot: async () => snapshot,
    mesh: async () => mesh,
  } as unknown as CoreSession;
}

test("KML paths resolve defaults and reject escapes before transaction commit", async (t) => {
  const { workspace } = fixture(t);
  const snapshot = { features: [], revision: 1 } as unknown as Snapshot;
  const part = { kind: "shape" } as Value;
  const makeRuntime = (statement: Statement, onCommit: () => void) => {
    const session = {
      snapshot: async () => snapshot,
      transaction: async (_label: string, work: () => Promise<unknown>) => {
        const result = await work();
        onCommit();
        return result;
      },
    } as unknown as CoreSession;
    const program: KmlProgram = { statements: [statement], source: "test" };
    const runtime = new KmlRuntime({ session, snapshot, outDir: workspace }, program);
    (runtime as unknown as { scope: { values: Map<string, Value> } }).scope.values.set("part", part);
    return runtime;
  };

  let committed = false;
  const exportStatement: Statement = {
    kind: "export",
    value: { kind: "ident", name: "part", line: 7, column: 11 },
    path: "../outside/model.step",
    options: {},
    line: 7,
    column: 4,
  };
  await assert.rejects(makeRuntime(exportStatement, () => { committed = true; }).run({ statements: [exportStatement], source: "test" }), (error) => {
    assert.ok(error instanceof KmlRuntimeError);
    assert.equal(error.code, "KML_PATH");
    assert.equal(error.line, 7);
    assert.equal(error.column, 4);
    return true;
  });
  assert.equal(committed, false);

  const renderStatement: Statement = {
    kind: "render",
    value: { kind: "ident", name: "part", line: 2, column: 8 },
    options: {},
    line: 2,
    column: 1,
  };
  const result = await makeRuntime(renderStatement, () => undefined).run({ statements: [renderStatement], source: "test" });
  assert.equal(result.renders[0]?.path, join(workspace, "render.png"));
});

test("render authorizes all derived views before writing any file", async (t) => {
  const { workspace, outside } = fixture(t);
  const outPath = join(workspace, "assembly.png");
  const escaped = join(workspace, "assembly-front.png");
  const target = join(outside, "sentinel");
  writeFileSync(target, "untouched");
  symlinkSync(outside, escaped, process.platform === "win32" ? "junction" : "dir");

  await assert.rejects(
    renderToFiles(renderSession(), outPath, { views: ["iso", "front"], width: 24, height: 24 }, undefined, (path) => resolveWorkspacePath(workspace, path)),
    { code: "PATH_OUTSIDE_WORKSPACE" },
  );
  assert.equal(existsSync(join(workspace, "assembly-iso.png")), false);
  assert.equal(readFileSync(target, "utf8"), "untouched");
});

test("render keeps normal multi-view output and rejects unknown runtime views", async (t) => {
  const { workspace } = fixture(t);
  const outPath = join(workspace, "assembly.png");
  const artifacts = await renderToFiles(renderSession(), outPath, { views: ["iso", "front"], width: 24, height: 24 }, undefined, (path) => resolveWorkspacePath(workspace, path));

  assert.deepEqual(artifacts.files.map((file) => file.path), [join(workspace, "assembly-iso.png"), join(workspace, "assembly-front.png")]);
  assert.ok(artifacts.files.every((file) => file.kind === "png" && file.bytes > 0));
  assert.ok(artifacts.files.every((file) => existsSync(file.path)));

  const unknownViews = { views: ["iso", "../outside"] } as unknown as RenderRequestOptions;
  await assert.rejects(renderToFiles(renderSession(), join(workspace, "unsafe.png"), unknownViews), /render: unsupported view \.\.\/outside/);
  assert.equal(existsSync(join(workspace, "unsafe-iso.png")), false);
});
