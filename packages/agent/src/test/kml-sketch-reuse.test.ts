import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMAND, type CoreSession, type Snapshot } from "../core/session.js";
import { KmlRuntime, KmlRuntimeError, type KmlState } from "../kml/runtime.js";
import { parseKml } from "../kml/index.js";

const SKETCH_ID = "profile_sk";
const EXTRUDE_ID = "profile__op1";
const POINTS: [number, number][] = [[0, 0], [10, 0], [10, 8], [0, 8]];

function model(points: [number, number][], closed = true, constraints: unknown[] = []) {
  return {
    points: points.map(([x, y], i) => ({ id: `p${i}`, x, y, fixed: false })),
    lines: Array.from({ length: closed ? points.length : points.length - 1 }, (_, i) => ({
      id: `l${i}`, p1: `p${i}`, p2: `p${(i + 1) % points.length}`,
    })),
    circles: [], arcs: [], ellipses: [], splines: [], constructionIds: [], constraints,
  };
}

function planeFrame(plane: "XY" | "XZ" | "YZ", offset: number) {
  if (plane === "XZ") return { origin: [0, -offset, 0], xAxis: [1, 0, 0], yAxis: [0, 0, 1], normal: [0, -1, 0] };
  if (plane === "YZ") return { origin: [offset, 0, 0], xAxis: [0, 1, 0], yAxis: [0, 0, 1], normal: [1, 0, 0] };
  return { origin: [0, 0, offset], xAxis: [1, 0, 0], yAxis: [0, 1, 0], normal: [0, 0, 1] };
}

function state(): KmlState {
  return {
    version: 1,
    scriptHash: "previous",
    symbols: { bracket: { featureId: EXTRUDE_ID, type: "Extrude" } },
    ops: { [EXTRUDE_ID]: { featureId: EXTRUDE_ID, type: "Extrude", signature: "previous" } },
    labels: { bracket: { kind: "feature", featureId: EXTRUDE_ID, type: "Extrude", params: { distanceMm: 20 } } },
  };
}

function script(points: [number, number][], offset?: number): string {
  return `kml 1\nunits(mm)\nprofile = polygon(${JSON.stringify(points)}, plane=xy${offset === undefined ? "" : `, offset=${offset}`})\nbracket = profile |> extrude(23)\n`;
}

function fixture(options: {
  points?: [number, number][];
  plane?: "XY" | "XZ" | "YZ";
  offset?: number;
  constraints?: unknown[];
  datums?: unknown[];
  projectionGroups?: unknown[];
  featureDependsOn?: string[] | null;
} = {}) {
  const plane = options.plane ?? "XY";
  const offset = options.offset ?? 0;
  const supportRef = offset === 0 ? "" : `${SKETCH_ID}__plane`;
  const frame = planeFrame(plane, offset);
  const sketchModel = model(options.points ?? POINTS, true, options.constraints ?? []);
  const savedSketch = {
    id: SKETCH_ID,
    planeKind: offset === 0 ? plane : "Datum",
    supportRef,
    plane: frame,
    model: sketchModel,
    ...(options.projectionGroups ? { projectionGroups: options.projectionGroups } : {}),
  };
  const snapshot = {
    documentId: "test",
    revision: 1,
    features: [{
      featureId: EXTRUDE_ID,
      type: "Extrude",
      paramsMm: [20],
      ...(options.featureDependsOn === null ? {} : { dependsOn: options.featureDependsOn ?? [SKETCH_ID] }),
    }],
    sketches: [{
      featureId: SKETCH_ID,
      type: "Sketch",
      planeKind: savedSketch.planeKind,
      points: sketchModel.points.length,
      lines: sketchModel.lines.length,
      circles: 0,
      constraints: sketchModel.constraints.length,
      supportRef,
      plane: frame,
    }],
    datums: options.datums ?? (offset === 0 ? [] : [{
      featureId: supportRef,
      type: "DatumPlane",
      definition: { type: "offset", base: { type: "principal", planeKind: plane }, offsetMm: offset },
      resolved: { originMm: frame.origin, xAxis: frame.xAxis, yAxis: frame.yAxis, normal: frame.normal },
    }]),
  } as unknown as Snapshot;
  const commands: { type: number; fields: Record<string, unknown> }[] = [];
  const transaction = { committed: false, rolledBack: false };
  const session = {
    snapshot: async () => snapshot,
    command: async (type: number, fields: Record<string, unknown> = {}) => {
      commands.push({ type, fields });
      return type === COMMAND.RequestSketch
        ? { featureId: SKETCH_ID, type: "Sketch", sketch: savedSketch }
        : {};
    },
    transaction: async (_name: string, run: () => Promise<unknown>) => {
      try {
        const result = await run();
        transaction.committed = true;
        return result;
      } catch (error) {
        transaction.rolledBack = true;
        throw error;
      }
    },
  } as unknown as CoreSession;
  return { session, snapshot, commands, transaction, savedSketch };
}

function runtime(source: string, ctx: ReturnType<typeof fixture>, incremental = true, previousState = state()): KmlRuntime {
  return new KmlRuntime({ session: ctx.session, snapshot: ctx.snapshot, state: incremental ? previousState : null, incremental }, parseKml(source));
}

test("KML incremental edit reuses equivalent sketch and existing extrusion", async () => {
  const ctx = fixture();
  const source = script(POINTS).replace("polygon([[0,0]", "polygon([[-0,0]");
  const result = await runtime(source, ctx).run(parseKml(source));
  assert.equal(result.symbols.profile?.featureId, SKETCH_ID);
  assert.equal(result.symbols.bracket?.featureId, EXTRUDE_ID);
  assert.ok(ctx.commands.some(({ type }) => type === COMMAND.RequestSketch));
  assert.equal(ctx.commands.some(({ type }) => type === COMMAND.CreateSketch), false);
  assert.ok(ctx.commands.some(({ type, fields }) =>
    type === COMMAND.SetFeatureParameter && fields["featureId"] === EXTRUDE_ID && fields["valueMm"] === 23));
  assert.equal(ctx.transaction.committed, true);
});

test("KML rejects changed or constrained existing sketches before mutation", async () => {
  const changed: [number, number][] = [[0, 0], [11, 0], [10, 8], [0, 8]];
  const constrained = [{ id: "c1", kind: "horizontal", refs: ["l0"], value: 0 }];
  const scenarios = [
    { ctx: fixture(), source: script(changed) },
    { ctx: fixture({ constraints: constrained }), source: script(POINTS) },
    { ctx: fixture({ projectionGroups: [{ id: "projection-1" }] }), source: script(POINTS) },
  ];
  for (const { ctx, source } of scenarios) {
    const program = parseKml(source);
    await assert.rejects(runtime(source, ctx).run(program), (error) => {
      assert.ok(error instanceof KmlRuntimeError);
      assert.equal(error.code, "KML_REBUILD_REQUIRED");
      return true;
    });
    assert.deepEqual(ctx.commands.map(({ type }) => type), [COMMAND.RequestSketch]);
    assert.equal(ctx.transaction.rolledBack, true);
  }
});

test("KML validates offset sketch against saved datum definition and resolved plane", async () => {
  const matching = fixture({ offset: 20 });
  const source = script(POINTS, 20);
  await runtime(source, matching).run(parseKml(source));
  assert.equal(matching.commands.some(({ type }) => type === COMMAND.CreateDatumPlane || type === COMMAND.CreateSketch), false);

  const changed = fixture({ offset: 20 });
  const changedSource = script(POINTS, 21);
  await assert.rejects(runtime(changedSource, changed).run(parseKml(changedSource)), { code: "KML_REBUILD_REQUIRED" });
  assert.deepEqual(changed.commands.map(({ type }) => type), [COMMAND.RequestSketch]);
  assert.equal(changed.transaction.rolledBack, true);
});

test("KML preserves set-only operation state and reuses a saved extrusion label", async () => {
  const ctx = fixture();
  const setSource = "set bracket.distance = 23\n";
  const setProgram = parseKml(setSource);
  const setResult = await runtime(setSource, ctx).run(setProgram);
  assert.equal(setResult.state.ops[EXTRUDE_ID]?.featureId, EXTRUDE_ID);

  const savedSetOnlyState: KmlState = {
    ...setResult.state,
    symbols: {},
    ops: {},
  };
  const source = script(POINTS).replace("extrude(23)", "extrude(24)");
  const result = await runtime(source, ctx, true, savedSetOnlyState).run(parseKml(source));
  assert.equal(result.symbols.bracket?.featureId, EXTRUDE_ID);
  assert.equal(ctx.commands.some(({ type }) => type === COMMAND.CreateExtrude), false);
  assert.ok(ctx.commands.some(({ type, fields }) =>
    type === COMMAND.SetFeatureParameter && fields["featureId"] === EXTRUDE_ID && fields["valueMm"] === 24));
});

test("KML refuses to duplicate a matching feature without saved ownership", async () => {
  const ctx = fixture();
  const unknownOwner: KmlState = { ...state(), symbols: {}, ops: {}, labels: {} };
  const source = script(POINTS).replace("extrude(23)", "extrude(24)");
  await assert.rejects(runtime(source, ctx, true, unknownOwner).run(parseKml(source)), { code: "KML_REBUILD_REQUIRED" });
  assert.equal(ctx.commands.some(({ type }) => type === COMMAND.CreateExtrude), false);
  assert.equal(ctx.commands.some(({ type }) => type === COMMAND.SetFeatureParameter), false);
  assert.equal(ctx.transaction.rolledBack, true);
});

test("KML refuses occupied extrusion IDs with missing or mismatched dependencies", async () => {
  const source = script(POINTS).replace("extrude(23)", "extrude(24)");
  for (const ctx of [
    fixture({ featureDependsOn: [] }),
    fixture({ featureDependsOn: ["other_sketch"] }),
    fixture({ featureDependsOn: null }),
  ]) {
    await assert.rejects(runtime(source, ctx).run(parseKml(source)), { code: "KML_REBUILD_REQUIRED" });
    assert.equal(ctx.commands.some(({ type }) => type === COMMAND.CreateExtrude), false);
    assert.equal(ctx.commands.some(({ type }) => type === COMMAND.SetFeatureParameter), false);
    assert.equal(ctx.transaction.rolledBack, true);
  }
});

test("KML still creates a fresh offset polyline sketch", async () => {
  const empty = { documentId: "test", revision: 0, features: [], sketches: [], datums: [] } as Snapshot;
  const commands: { type: number; fields: Record<string, unknown> }[] = [];
  const session = {
    snapshot: async () => empty,
    command: async (type: number, fields: Record<string, unknown> = {}) => { commands.push({ type, fields }); return {}; },
    transaction: async (_name: string, run: () => Promise<unknown>) => run(),
  } as unknown as CoreSession;
  const source = "path = polyline([(0,0),(10,0),(10,10)], plane=xz, offset=4)\n";
  const program = parseKml(source);
  await new KmlRuntime({ session, snapshot: empty }, program).run(program);
  assert.equal(commands.find(({ type }) => type === COMMAND.CreateSketch)?.fields["planeKind"], "Datum");
  assert.ok(commands.some(({ type }) => type === COMMAND.CreateDatumPlane));
});
