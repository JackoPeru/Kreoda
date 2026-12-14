import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Workspace } from "../api/workspace.js";
import { findCoreBinary } from "../core/locate.js";
import { COMMAND, CoreError, CoreSession, type CoreResponse } from "../core/session.js";
import { verifyExport } from "../quality/export.js";

const core = findCoreBinary();

function tempWorkspace(): { w: Workspace; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "kreoda-test-"));
  return { w: new Workspace({ projectPath: join(dir, "model.icad"), workDir: dir, coreBinary: core }), dir };
}

test("core session creates B-Rep, decodes mesh and measures exactly", async () => {
  const s = new CoreSession(core, "unit");
  await s.start();
  await s.command(3, { featureId: "b", widthMm: 100, heightMm: 50, depthMm: 20 });
  const mesh = await s.mesh("b", 1);
  assert.equal(mesh.indices.length / 3, 12);
  assert.ok(Math.abs(mesh.volumeMm3 - 100000) < 1);
  assert.deepEqual(mesh.faces.map((f) => f.persistentFaceId).sort(), [
    "b:box.+X", "b:box.+Y", "b:box.+Z", "b:box.-X", "b:box.-Y", "b:box.-Z",
  ]);
  const v = await s.query<{ volumeMm3: number }>("measureVolume", { featureId: "b" });
  assert.ok(Math.abs(v.volumeMm3 - 100000) < 1e-6);
  await s.close();
});

test("KML models a filleted shelled enclosure and evaluates mandatory asserts", async () => {
  const { w, dir } = tempWorkspace();
  await w.open();
  const result = await w.evaluate(`kml 1
units(mm)
body = box(100, 60, 30)
  |> fillet(edges.vertical, r=3)
  |> shell(t=2, open=faces.top)
assert valid(body)
assert height(body) == 30
assert thickness(body) >= 1.8mm
`, { strict: true, save: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.asserts.every((a) => a.ok));
  const check = await w.validate({ includeThickness: true });
  assert.equal(check.geometryValid, true);
  await w.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a failed mandatory assert rolls back the whole transaction", async () => {
  const { w, dir } = tempWorkspace();
  const before = await w.open();
  const result = await w.evaluate(`kml 1
units(mm)
b = box(20, 20, 20)
assert volume(b) == 1mm3
`, { strict: true, save: true });
  assert.equal(result.ok, false);
  assert.equal(result.committed, false);
  const after = await w.refresh();
  assert.equal(after.revision, before.revision);
  assert.equal(after.features.length, 0);
  await w.close();
  rmSync(dir, { recursive: true, force: true });
});

test("workspace reconciles an authoritative stale owner and can begin again", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    const initial = await w.evaluate("kml 1\nunits(mm)\nbase = box(10, 10, 10)\n", { strict: true, save: true });
    assert.equal(initial.ok, true, JSON.stringify(initial.error));
    const before = await w.refresh();
    const stateBefore = structuredClone(w.kmlState);
    const projectBefore = readFileSync(join(dir, "model.icad"));

    const { transactionId } = await w.beginTransaction("stale-owner");
    const staged = await w.evaluate("kml 1\nunits(mm)\npending = box(20, 10, 10)\n", { strict: true });
    assert.equal(staged.ok, true, JSON.stringify(staged.error));
    assert.equal(staged.staged, true);

    const session = (w as unknown as { session: CoreSession }).session;
    const internal = session as unknown as {
      rawRequest(type: number, body: Record<string, unknown>, opts?: { transactionId?: string }): Promise<CoreResponse>;
    };
    const rawRequest = internal.rawRequest.bind(session);
    assert.equal((await rawRequest(COMMAND.RollbackTransaction, { transactionId })).status, "ok");
    const stale = await rawRequest(COMMAND.RequestSnapshot, { transactionId });
    assert.equal(stale.status, "error");
    assert.equal(stale.errorCode, "NO_TRANSACTION");

    let rollbackResponse: CoreResponse | undefined;
    internal.rawRequest = async (type, body, opts) => {
      const response = await rawRequest(type, body, opts);
      if (type === COMMAND.RollbackTransaction) rollbackResponse = response;
      return response;
    };
    try {
      await w.rollbackTransaction();
    } finally {
      internal.rawRequest = rawRequest;
    }
    assert.equal(rollbackResponse?.status, "error");
    assert.equal(rollbackResponse?.errorCode, "NO_TRANSACTION");
    assert.equal(w.transactionId, null);
    assert.equal(w.transactionState, null);
    assert.deepEqual(w.kmlState, stateBefore);
    const after = await w.refresh();
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.features.map((feature) => feature.featureId), before.features.map((feature) => feature.featureId));
    assert.deepEqual(readFileSync(join(dir, "model.icad")), projectBefore);
    assert.equal(existsSync(join(dir, "model.icad.kmlstate.json")), false);

    await w.beginTransaction("after-stale-owner");
    await w.rollbackTransaction();
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("NO_TRANSACTION while resolving a lost commit keeps transaction state unknown", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    const initial = await w.evaluate("kml 1\nunits(mm)\nbase = box(10, 10, 10)\n", { strict: true, save: true });
    assert.equal(initial.ok, true, JSON.stringify(initial.error));
    const projectBefore = readFileSync(join(dir, "model.icad"));
    const { transactionId } = await w.beginTransaction("lost-commit");
    const staged = await w.evaluate("kml 1\nunits(mm)\npending = box(20, 10, 10)\n", { strict: true });
    assert.equal(staged.staged, true);
    const stagedState = structuredClone(w.kmlState);

    const session = (w as unknown as { session: CoreSession }).session;
    const internal = session as unknown as {
      rawRequest(type: number, body: Record<string, unknown>, opts?: { transactionId?: string }): Promise<CoreResponse>;
    };
    const rawRequest = internal.rawRequest.bind(session);
    internal.rawRequest = async (type, body, opts) => {
      if (type === COMMAND.CommitTransaction) {
        await rawRequest(type, body, opts);
        throw new Error("commit response lost");
      }
      if (type === COMMAND.RollbackTransaction) {
        return {
          protocolVersion: 1,
          requestId: "synthetic-resolution-no-tx",
          status: "error",
          errorCode: "NO_TRANSACTION",
          errorMessage: "no transaction while resolving lost commit",
        };
      }
      return rawRequest(type, body, opts);
    };

    try {
      await assert.rejects(w.commitTransaction(), (error: unknown) => error instanceof Error && error.message === "commit response lost");
    } finally {
      internal.rawRequest = rawRequest;
    }
    assert.equal(w.transactionId, transactionId);
    assert.equal(w.transactionState, "unknown");
    assert.deepEqual(w.kmlState, stagedState);
    assert.deepEqual(readFileSync(join(dir, "model.icad")), projectBefore);
    assert.equal(existsSync(join(dir, "model.icad.kmlstate.json")), false);
    await assert.rejects(w.beginTransaction("must-stay-blocked"), (error: unknown) => error instanceof CoreError && error.code === "TRANSACTION_BUSY");
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("synchronous transaction owner failure releases its user count", async () => {
  const session = new CoreSession(core, "synchronous-owner-failure");
  try {
    await session.start();
    await session.beginTransaction("sync-owner");
    await assert.rejects(
      Promise.resolve().then(() => session.withTransactionOwner("sync-owner", () => { throw new Error("sync callback failure"); })),
      /sync callback failure/,
    );
    await session.rollbackTransaction("sync-owner");
    assert.equal(session.transactionId, null);
  } finally {
    await session.close();
  }
});

test("workspace fences simultaneous transaction begin and end", async () => {
  const { w, dir } = tempWorkspace();
  try {
    const begins = await Promise.allSettled([
      w.beginTransaction("first-owner"),
      w.beginTransaction("second-owner"),
    ]);
    assert.equal(begins.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(begins.filter((result) => result.status === "rejected").length, 1);
    assert.ok(w.transactionId === "first-owner" || w.transactionId === "second-owner");

    const ends = await Promise.allSettled([w.rollbackTransaction(), w.commitTransaction()]);
    assert.equal(ends.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(ends.filter((result) => result.status === "rejected").length, 1);
    assert.equal(w.transactionId, null);
    assert.equal(w.transactionState, null);

    await w.beginTransaction("after-race");
    await w.rollbackTransaction();
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tainted commit is acknowledged rollback and workspace state is restored", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    const initial = await w.evaluate("kml 1\nunits(mm)\nbase = box(10, 10, 10)\n", { strict: true, save: true });
    assert.equal(initial.ok, true, JSON.stringify(initial.error));
    const before = await w.refresh();
    const stateBefore = structuredClone(w.kmlState);
    const projectBefore = readFileSync(join(dir, "model.icad"));
    const { transactionId } = await w.beginTransaction("tainted-commit");
    const session = (w as unknown as { session: CoreSession }).session;

    await session.withTransactionOwner(transactionId, async () => {
      await session.command(COMMAND.CreateBox, { featureId: "tx-fa", widthMm: 10, heightMm: 10, depthMm: 10 });
      await session.command(COMMAND.CreateBox, { featureId: "tx-fb", widthMm: 10, heightMm: 10, depthMm: 10 });
      await session.command(COMMAND.SetFeatureParameter, { featureId: "tx-fb", paramName: "depthMm", expression: "tx-fa.widthMm + 5" });
      await assert.rejects(
        session.command(COMMAND.SetFeatureParameter, { featureId: "tx-fa", paramName: "widthMm", expression: "tx-fb.depthMm" }),
        (error: unknown) => error instanceof CoreError,
      );
    });

    await assert.rejects(w.commitTransaction(), (error: unknown) => error instanceof CoreError && error.code === "TRANSACTION_TAINTED");
    assert.equal(w.transactionId, null);
    assert.deepEqual(w.kmlState, stateBefore);
    const after = await w.refresh();
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.features.map((feature) => feature.featureId), before.features.map((feature) => feature.featureId));
    assert.deepEqual(readFileSync(join(dir, "model.icad")), projectBefore);
    assert.equal(existsSync(join(dir, "model.icad.kmlstate.json")), false);

    await w.beginTransaction("after-taint");
    await w.rollbackTransaction();
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("competing transaction end commands preserve one owner", async () => {
  const s = new CoreSession(core, "transaction-end-race");
  let releaseCommit = () => {};
  let pendingCommit: Promise<CoreResponse> | null = null;
  const internal = s as unknown as {
    rawRequest(type: number, body: Record<string, unknown>, opts?: { transactionId?: string }): Promise<CoreResponse>;
  };
  const rawRequest = internal.rawRequest.bind(s);
  try {
    await s.start();
    await s.beginTransaction("end-race");

    let enteredCommit = () => {};
    const entered = new Promise<void>((resolve) => { enteredCommit = resolve; });
    const gate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    internal.rawRequest = async (type, body, opts) => {
      if (type === COMMAND.CommitTransaction) {
        enteredCommit();
        await gate;
      }
      return rawRequest(type, body, opts);
    };

    pendingCommit = s.commitTransaction("end-race");
    await entered;
    const busy = (error: unknown): boolean => error instanceof CoreError && error.code === "TRANSACTION_BUSY";
    await assert.rejects(s.rollbackTransaction("end-race"), busy);
    await assert.rejects(s.commitTransaction("end-race"), busy);
    await assert.rejects(s.beginTransaction("second-owner"), busy);
    assert.equal(s.transactionId, "end-race");

    releaseCommit();
    await pendingCommit;
    assert.equal(s.transactionId, null);
    await s.beginTransaction("second-owner");
    await s.rollbackTransaction("second-owner");
  } finally {
    releaseCommit();
    internal.rawRequest = rawRequest;
    await pendingCommit?.catch(() => undefined);
    await s.close();
  }
});

test("incremental edit changes a hole and preserves its persistent id", async () => {
  const { w, dir } = tempWorkspace();
  await w.open();
  const base = await w.evaluate(`kml 1
units(mm)
b = box(60, 40, 20) |> hole(d=8, at=(0,0)) @h1
assert diameter(h1) == 8mm
`, { strict: true, save: true });
  assert.equal(base.ok, true, JSON.stringify(base.error));
  const before = w.kmlState?.labels?.["h1"]?.featureId;
  const edit = await w.evaluate("set h1.diameter = 10\nassert diameter(h1) == 10mm\n", { incremental: true, strict: true, save: true });
  assert.equal(edit.ok, true, JSON.stringify(edit));
  const after = w.kmlState?.labels?.["h1"]?.featureId;
  assert.equal(before, after);
  const snap = await w.refresh();
  const hole = snap.features.find((f) => f.featureId === after)!;
  assert.ok(Math.abs((hole.paramsMm[0] ?? 0) - 10) < 1e-6);
  await w.close();
  rmSync(dir, { recursive: true, force: true });
});

test("ICAD stores incremental KML state and restores it with a checkpoint", async () => {
  const { w, dir } = tempWorkspace();
  const project = join(dir, "model.icad");
  const sidecar = `${project}.kmlstate.json`;
  try {
    const seed = await w.evaluate("part = box(10,20,30)", { save: false });
    assert.equal(seed.ok, true);
    const id = seed.symbols["part"]!.featureId;
    await w.current.save(project);
    writeFileSync(sidecar, JSON.stringify(w.kmlState)); // Legacy archive without embedded metadata.
    await w.close();
    await w.open();
    assert.equal(w.kmlState?.labels?.["part"]?.featureId, id);
    await w.saveProject();
    writeFileSync(sidecar, "obsolete");
    await w.close();
    await w.open();
    assert.equal(w.kmlState?.labels?.["part"]?.featureId, id);
    const original = readFileSync(project);
    const checkpoint = await w.checkpoint();
    assert.deepEqual(readFileSync(project), original);

    const edit = await w.evaluate("set part.width = 15", { incremental: true });
    assert.equal(edit.ok, true, JSON.stringify(edit.error));
    assert.equal((await w.current.query<{ volumeMm3: number }>("measureVolume", { featureId: id })).volumeMm3, 9000);
    await w.undo();
    assert.equal((await w.current.query<{ volumeMm3: number }>("measureVolume", { featureId: id })).volumeMm3, 6000);
    await w.redo();
    assert.equal((await w.current.query<{ volumeMm3: number }>("measureVolume", { featureId: id })).volumeMm3, 9000);

    const invalid = join(dir, "invalid.icad");
    writeFileSync(invalid, "broken");
    const edited = readFileSync(project);
    await assert.rejects(w.restoreCheckpoint(invalid));
    assert.deepEqual(readFileSync(project), edited);
    assert.equal((await w.current.query<{ volumeMm3: number }>("measureVolume", { featureId: id })).volumeMm3, 9000);

    await w.restoreCheckpoint(checkpoint.path);
    assert.equal(w.kmlState?.labels?.["part"]?.featureId, id);
    assert.equal((await w.current.query<{ volumeMm3: number }>("measureVolume", { featureId: id })).volumeMm3, 6000);
    assert.equal(readFileSync(sidecar, "utf8"), "obsolete");
    await w.close();
    await w.open();
    assert.ok(w.current.openedKmlStateJson);
    assert.equal(w.kmlState?.labels?.["part"]?.featureId, id);
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed ICAD save reports the committed in-memory model", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    mkdirSync(join(dir, "model.icad"));
    const result = await w.evaluate("part = box(10,20,30)");
    assert.equal(result.ok, false);
    assert.equal(result.committed, true);
    assert.equal(result.error?.code, "SAVE_FAILED");
    assert.equal((await w.refresh()).features.length, 1);
    assert.equal(existsSync(join(dir, "model.icad.kmlstate.json")), false);
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("export verifies STL and renders a CPU PNG", async () => {
  const { w, dir } = tempWorkspace();
  await w.open();
  const r = await w.evaluate(`kml 1
units(mm)
b = box(40, 30, 20) |> hole(d=5, at=(0,0))
export(b, "part.stl")
render(b, path="preview.png", views=["iso","front"], width=320, height=240)
`, { strict: true, save: true, verifyExports: true });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.exports[0]?.verification?.ok, true, JSON.stringify(r.exports[0]));
  const png = readFileSync(join(dir, "preview-iso.png"));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  await w.close();
  rmSync(dir, { recursive: true, force: true });
});

test("export verifies glTF sidecar and GLB, and rejects missing or empty sidecar", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    const model = await w.evaluate("kml 1\nunits(mm)\nbracket = box(60, 40, 20)\n", { strict: true, save: true });
    assert.equal(model.ok, true, JSON.stringify(model.error));

    const gltfPath = join(dir, "bracket.gltf");
    const gltf = await w.export("gltf", gltfPath);
    assert.equal(gltf.ok, true, JSON.stringify(gltf));
    assert.equal(JSON.parse(readFileSync(gltfPath, "utf8")).buffers[0].uri, "bracket.gltf.bin");
    assert.ok(Math.abs((gltf.measurements?.volumeMm3 ?? 0) - 48_000) < 1);

    const glb = await w.export("glb", join(dir, "bracket.glb"));
    assert.equal(glb.ok, true, JSON.stringify(glb));

    const sidecar = join(dir, "bracket.gltf.bin");
    const originalJson = readFileSync(gltfPath, "utf8");
    const document = JSON.parse(originalJson);
    document.buffers[0].uri = `data:application/octet-stream;base64,${readFileSync(sidecar).toString("base64")}`;
    writeFileSync(gltfPath, JSON.stringify(document));
    assert.equal((await verifyExport(w.current, gltfPath, core, "gltf")).ok, true);

    for (const uri of ["../outside.bin", "https://example.invalid/bracket.bin"]) {
      document.buffers[0].uri = uri;
      writeFileSync(gltfPath, JSON.stringify(document));
      const unsafe = await verifyExport(w.current, gltfPath, core, "gltf");
      assert.equal(unsafe.ok, false);
      assert.match(unsafe.checks.find((check) => check.code === "GLTF_BUFFER")?.detail ?? "", /sibling file/);
      assert.equal(unsafe.checks.some((check) => check.code === "ROUNDTRIP_IMPORT"), false);
    }

    writeFileSync(gltfPath, originalJson);
    const emptyDocument = JSON.parse(originalJson);
    emptyDocument.meshes = [];
    writeFileSync(gltfPath, JSON.stringify(emptyDocument));
    const emptyMesh = await verifyExport(w.current, gltfPath, core, "gltf");
    assert.equal(emptyMesh.ok, false);
    assert.equal(emptyMesh.checks.find((check) => check.code === "GLTF_TRIANGLES")?.ok, false);
    writeFileSync(gltfPath, originalJson);

    rmSync(sidecar);
    for (const contents of [undefined, Buffer.alloc(0)]) {
      if (contents) writeFileSync(sidecar, contents);
      const report = await verifyExport(w.current, gltfPath, core, "gltf");
      const failure = report.checks.find((check) => check.code === "GLTF_BUFFER");
      assert.equal(report.ok, false);
      assert.equal(failure?.ok, false, JSON.stringify(report));
      assert.match(failure?.detail ?? "", /bracket\.gltf\.bin/);
      assert.equal(report.checks.some((check) => check.code === "ROUNDTRIP_IMPORT"), false);
      rmSync(sidecar, { force: true });
    }
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KML gear uses the pressure angle and centres the bore for odd tooth counts", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    const result = await w.evaluate(`
gear15 = gear(module=2, teeth=24, thickness=10, pressureAngle=15)
gear25 = gear(module=2, teeth=24, thickness=10, pressureAngle=25)
odd = gear(module=2, teeth=23, thickness=10, bore=8)
assert valid(gear15)
assert valid(gear25)
assert valid(odd)
`, { strict: true, save: true });
    assert.equal(result.ok, true, JSON.stringify(result.error));

    const snapshot = await w.current.snapshot();
    async function tipHalfAngle(featureId: string): Promise<number> {
      const extrusion = snapshot.features.find((feature) => feature.featureId === featureId);
      assert.equal(extrusion?.type, "Extrude");
      const { sketch } = await w.current.command(COMMAND.RequestSketch, { featureId: extrusion!.dependsOn[0] });
      const { points } = (sketch as { model: { points: { x: number; y: number }[] } }).model;
      const angles = points.filter(({ x, y }) => Math.abs(Math.hypot(x, y) - 26) < 1e-6)
        .map(({ x, y }) => Math.atan2(y, x));
      assert.equal(angles.length, 48);
      return Math.min(...angles.filter((angle) => angle > 0));
    }

    assert.ok(Math.abs(await tipHalfAngle(result.symbols.gear15!.featureId) - 0.0336654) < 1e-6);
    assert.ok(Math.abs(await tipHalfAngle(result.symbols.gear25!.featureId) - 0.0203579) < 1e-6);

    const { faces } = await w.current.query<{ faces: { radiusMm: number; centroidMm: number[] }[] }>("findFaces", {
      featureId: result.symbols.odd!.featureId, surfaceType: "cylinder",
    });
    assert.equal(faces.length, 1);
    assert.equal(faces[0]!.radiusMm, 4);
    assert.ok(Math.hypot(...faces[0]!.centroidMm.slice(0, 2)) < 1e-6);

    const projectPath = join(dir, "model.icad");
    const before = readFileSync(projectPath);
    const revision = (await w.current.snapshot()).revision;
    for (const [teeth, angle] of [[24, 90], [6, 35], [80, 35]]) {
      const invalid = await w.evaluate(`invalid = gear(module=2, teeth=${teeth}, thickness=10, pressureAngle=${angle})`, { strict: true, save: true });
      assert.equal(invalid.error?.code, "KML_GEAR");
      assert.equal(invalid.committed, false);
      assert.equal((await w.current.snapshot()).revision, revision);
      assert.deepEqual(readFileSync(projectPath), before);
    }
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KML thread lowers to the native swept helical thread", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    const r = await w.evaluate("kml 1\nunits(mm)\nrod = cylinder(4.08, 6) |> thread(major=10, pitch=1.5, length=6)\nassert valid(rod)\n", { strict: true, save: true });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    const snap = await w.refresh();
    assert.ok(snap.features.some((f) => f.type === "Thread"));
    const m = await w.inspect("bbox") as { bboxMm: number[] };
    assert.ok((m.bboxMm[3]! - m.bboxMm[0]!) > 9);
    const nut = await w.evaluate("kml 1\nunits(mm)\nblock = box(24,24,6) |> hole(d=10, at=(0,0))\nnut = block |> thread(major=10,pitch=1.5,length=6,internal=true,center=(12,12))\nassert valid(nut)\n", { strict: true, save: true });
    assert.equal(nut.ok, true, JSON.stringify(nut.error));
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KML surface loft, sweep, offset, trim and extend lower end-to-end", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    const r = await w.evaluate(`kml 1
units(mm)
lower = polygon([(0,0),(20,0),(20,10),(0,10)])
upper = polygon([(5,2),(15,2),(15,8),(5,8)], offset=20)
loft = lower |> surface_loft(upper)
assert valid(loft)
assert area(loft) > 0
assert near(bbox(loft)[5], 20, 0.01)
profile = polygon([(0,0),(0,8),(5,8),(5,0)])
path = polyline([(0,0),(0,20),(4,24)], plane=xz)
swept = profile |> surface_sweep(path)
assert valid(swept)
assert area(swept) > 0
assert near(bbox(swept)[5], 24, 0.05)
flat = polygon([(0,0),(20,0),(20,10),(0,10)]) |> surface_extrude(d=10)
grown = flat |> surface_offset(d=-2)
assert valid(grown)
assert area(grown) > area(flat)
cyl = polyline([(10,0),(10,10)], plane=xz) |> surface_revolve(angle=360, axis=axis.z)
cutter = polyline([(-20,5),(40,5)], plane=xz, offset=-10) |> surface_extrude(d=20)
trimmed = cyl |> surface_trim(tool=cutter, keep=faces.all, uv=[0.5,0.2])
assert valid(trimmed)
assert area(trimmed) > 100
assert area(trimmed) < 600
plane = polyline([(0,0),(10,0)]) |> surface_extrude(d=20)
extended = plane |> surface_extend(edge=edges.top, d=3)
assert valid(extended)
assert area(extended) > area(plane)
`, { strict: true, save: true });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    const snap = await w.refresh();
    for (const type of ["SurfaceLoft", "SurfaceSweep", "SurfaceOffset", "SurfaceTrim", "SurfaceExtend"]) {
      assert.ok(snap.features.some((f) => f.type === type), `missing ${type}`);
    }
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KML surface sew joins adjacent patches and closes a box", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    const r = await w.evaluate(`kml 1
units(mm)
a = polyline([(0,0),(10,0)]) |> surface_extrude(d=10)
b = polyline([(0,0),(10,0)], plane=yz) |> surface_extrude(d=10)
sewn = a |> surface_sew(b)
assert valid(sewn)
assert near(area(sewn), 200, 0.1)
side = polygon([(0,0),(10,0),(10,10),(0,10)]) |> surface_extrude(d=10)
bottom = polyline([(0,0),(10,0)], plane=xz, offset=-10) |> surface_extrude(d=10)
top = polyline([(0,10),(10,10)], plane=xz, offset=-10) |> surface_extrude(d=10)
box = side |> surface_sew(bottom, top, makeSolid=true)
assert valid(box)
assert volume(box) > 0
`, { strict: true, save: true });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    const snap = await w.refresh();
    assert.ok(snap.features.some((f) => f.type === "SurfaceSew"));
    assert.ok(snap.features.some((f) => f.type === "SurfaceSewnSolid"));
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KML surface extrude and thicken flow through the native surface commands", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    const r = await w.evaluate(`kml 1
units(mm)
profile = polygon([(0,0),(40,0),(40,20),(0,20)], plane=xy)
s = profile |> surface_extrude(d=10)
assert valid(s)
assert area(s) > 0
solid = s |> surface_thicken(t=2)
assert valid(solid)
assert volume(solid) > 0
assert height(solid) == 10mm
`, { strict: true, save: true });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    const snap = await w.refresh();
    assert.ok(snap.features.some((f) => f.type === "SurfaceExtrude"));
    assert.ok(snap.features.some((f) => f.type === "SurfaceThicken"));
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approximate external and internal square threads are real B-Rep geometry", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    const r = await w.evaluate("kml 1\nunits(mm)\nr = threaded_rod(d=10, pitch=1.5, length=3, segments=8)\nassert valid(r)\nassert near(width(r), 10mm, 0.05)\nassert height(r) == 3mm\n", { strict: true, save: true });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    const v = await w.validate();
    assert.equal(v.geometryValid, true);
    const m = await w.inspect("bbox") as { bboxMm: number[] };
    assert.ok(Math.abs((m.bboxMm[3]! - m.bboxMm[0]!) - 10) < 0.05);
    const nut = await w.evaluate("kml 1\nunits(mm)\nn = threaded_hole(d=10, pitch=1.5, depth=3, block=20, segments=8)\nassert valid(n)\nassert near(width(n), 20mm, 0.05)\n", { strict: true, save: true });
    assert.equal(nut.ok, true, JSON.stringify(nut.error));
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CPU renderer supports section/xray/four-view and an SVG blueprint", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    await w.evaluate("kml 1\nunits(mm)\nb = box(50, 30, 20) |> hole(d=6, at=(0,0))\nassert valid(b)\n", { strict: true, save: true });
    const views = await w.render(join(dir, "views.png"), { views: ["iso", "top"], width: 240, height: 180, mode: "xray", section: { axis: "z", offsetMm: 10 } });
    assert.equal(views.files.length, 2);
    for (const f of views.files) {
      const png = readFileSync(f.path);
      assert.deepEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
    }
    const combo = await w.render(join(dir, "combo.png"), { combine: true, width: 400, height: 300 });
    assert.equal(combo.files[0]?.kind, "four-view-png");
    const bp = await w.render(join(dir, "plan.svg"), { blueprint: true });
    assert.equal(bp.files[0]?.kind, "blueprint-svg");
    const svg = readFileSync(join(dir, "plan.svg"), "utf8");
    assert.match(svg, /KREODA BLUEPRINT/);
    assert.match(svg, /HIDDEN LINES/);
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("print check reports exact, heuristic and estimate facts", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    await w.evaluate("kml 1\nunits(mm)\nb = box(60, 40, 30) |> shell(t=2, open=faces.top)\nassert valid(b)\n", { strict: true, save: true });
    const pc = await w.printCheck({ profile: "bambu-x1c", material: "pla" });
    assert.equal(pc.profile.id, "bambu-x1c");
    assert.ok(pc.findings.some((f) => f.code === "PRINT_MASS_ESTIMATE" && f.basis === "estimate"));
    assert.ok(pc.massEstimateG && pc.massEstimateG > 0);
    assert.ok(pc.orientations.length > 0);
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("semantic selectors resolve persistent topology", async () => {
  const { w, dir } = tempWorkspace();
  try {
    await w.open();
    await w.evaluate("kml 1\nunits(mm)\nb = box(80, 50, 20) |> fillet(edges.vertical, r=4)\nassert valid(b)\n", { strict: true, save: true });
    const top = await w.inspect("select", { selector: { kind: "selector", family: "faces", terms: ["top"], raw: "faces.top" } }) as { entities: { persistentId: string; surfaceType?: string; normal?: number[] }[] };
    assert.ok(top.entities.length >= 1, JSON.stringify(top));
    assert.equal(top.entities[0]!.surfaceType, "plane");
    assert.ok((top.entities[0]!.normal?.[2] ?? 0) > 0.99);
    assert.match(top.entities[0]!.persistentId, /^b/);
  } finally {
    await w.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KML direction selectors use plane normals and straight edge directions", async () => {
  const { w, dir } = tempWorkspace();
  const cylinder = tempWorkspace();
  try {
    await w.open();
    const report = await w.evaluate(`
body = box(40, 30, 20)
assert count(edges.linear.parallel_to(axis = [0, 0, -1])) == 4
assert count(faces.planar.parallel_to(axis.z)) == 2
assert count(faces.perpendicular_to(axis = axis.z)) == 4
`, { strict: true, save: true });
    assert.equal(report.ok, true, JSON.stringify(report.error ?? report.asserts));
    assert.equal(report.asserts.length, 3);

    await cylinder.w.open();
    const round = await cylinder.w.evaluate("body = cylinder(5, 12)\nassert count(edges.parallel_to(axis.z)) == 1");
    assert.equal(round.ok, true, JSON.stringify(round.error ?? round.asserts));

    const file = join(dir, "model.icad");
    const before = readFileSync(file);
    const revision = (await w.current.snapshot()).revision;
    const zero = await w.evaluate(`
set body.width = 45
assert count(faces.parallel_to([0, 0, 0])) == 2
`, { strict: true, incremental: true, save: true });
    assert.equal(zero.error?.code, "KML_ASSERT_FAILED");
    assert.match(zero.asserts[0]?.message ?? "", /requires a finite nonzero axis/);
    assert.equal(zero.committed, false);
    assert.equal((await w.current.snapshot()).revision, revision);
    assert.deepEqual(readFileSync(file), before);

    const absent = await w.evaluate("assert count(edges.parallel_to()) == 4", { incremental: true });
    assert.equal(absent.compile.diagnostics[0]?.code, "KML_SELECTOR");
    assert.equal(absent.committed, false);
  } finally {
    await w.close();
    await cylinder.w.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(cylinder.dir, { recursive: true, force: true });
  }
});
