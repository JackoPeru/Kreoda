import { test, expect, _electron as electron } from "@playwright/test";
import { CommandType, frameMessage, PROTOCOL_VERSION } from "@kreoda/protocol";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boot, openProperties, runBar, snapOf } from "./helpers";

let queryId = 0;

type Face = { persistentId: string; sourceBinding?: { persistentFaceId?: string } };

async function nativeQuery(page: import("@playwright/test").Page, method: string, params: Record<string, unknown>) {
  const live = await page.evaluate(() => globalThis.window.kreoda.sessionSnapshot()) as { documentId?: unknown };
  if (typeof live.documentId !== "string" || !live.documentId) throw new Error("Current session has no documentId");
  const frame = frameMessage(Buffer.from(JSON.stringify({
    protocolVersion: PROTOCOL_VERSION,
    requestId: `phase15-assembly-angle-${++queryId}`,
    documentId: live.documentId,
    type: CommandType.RequestSessionQuery,
    method,
    params,
  })));
  const response = await page.evaluate(payload => globalThis.window.kreoda.invoke(payload), Buffer.from(frame).toString("base64"));
  const parsed = JSON.parse(Buffer.from(response, "base64").toString("utf8")) as {
    status: string;
    errorMessage?: string;
    result: unknown;
  };
  if (parsed.status !== "ok") throw new Error(parsed.errorMessage ?? `${method} failed`);
  return parsed.result;
}

async function sourceFaceId(window: import("@playwright/test").Page, featureId: string): Promise<string> {
  const result = await nativeQuery(window, "findFaces", { featureId }) as { faces: Face[] };
  const face = result.faces.find(candidate => candidate.sourceBinding?.persistentFaceId === "box.+Z");
  if (!face) throw new Error(`source face box.+Z not found for ${featureId}`);
  return face.persistentId;
}

async function measureAngle(window: import("@playwright/test").Page, movingId: string, fixedId: string): Promise<number> {
  const [a, b] = await Promise.all([sourceFaceId(window, movingId), sourceFaceId(window, fixedId)]);
  const result = await nativeQuery(window, "measureAngle", { a, b }) as { angleDeg: number };
  return result.angleDeg;
}

async function selectFace(window: import("@playwright/test").Page, featureId: string): Promise<void> {
  await window.evaluate(id => (window as unknown as {
    __kreoda_test: { selectFace: (featureId: string, role: string) => unknown };
  }).__kreoda_test.selectFace(id, "box.+Z"), featureId);
  expect((await snapOf(window)).selectedIds).toEqual([`${featureId}:box.+Z`]);
}

function removeProfile(profile: string): void {
  const root = fs.realpathSync(os.tmpdir());
  const target = fs.realpathSync(profile);
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || path.dirname(relative) !== "." ||
      !path.basename(target).startsWith("kreoda-phase15-assembly-angle-")) {
    throw new Error("Refusing to remove profile outside its isolated temp directory");
  }
  fs.rmSync(target, { recursive: true, force: true });
}

test("AssemblyMatePanel creates, solves, undoes, and persists a native 30 degree angle", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "kreoda-phase15-assembly-angle-"));
  const saved = path.join(profile, "angle.icad");
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
  let evidence: Record<string, unknown> = { selection: "__kreoda_test.selectFace (deterministic selection hook)" };
  try {
    const launched = await boot({ ...process.env, KREODA_BACKGROUND_TEST: "1" }, [`--user-data-dir=${profile}`]);
    app = launched.app;
    const { window } = launched;

    await runBar(window, "box 20 15 10");
    const source = (await snapOf(window)).bodies.find(body => body.type === "Box")!;
    expect(source).toBeTruthy();
    const fixedId = await window.evaluate(id => (window as unknown as { __kreoda_test: { assemblyMateE2E: {
      instance: (sourceId: string, x: number, y: number, z: number) => Promise<string>;
    } } }).__kreoda_test.assemblyMateE2E.instance(id, 12, 0, 0), source.id);
    const movingId = await window.evaluate(id => (window as unknown as { __kreoda_test: { assemblyMateE2E: {
      instance: (sourceId: string, x: number, y: number, z: number) => Promise<string>;
    } } }).__kreoda_test.assemblyMateE2E.instance(id, -18, 7, 3), source.id);
    await window.evaluate(id => (window as unknown as { __kreoda_test: { assemblyMateE2E: {
      ground: (instanceId: string) => Promise<void>;
    } } }).__kreoda_test.assemblyMateE2E.ground(id), fixedId);

    const beforeMate = await snapOf(window);
    const fixedBefore = beforeMate.bodies.find(body => body.id === fixedId)!;
    const movingBefore = beforeMate.bodies.find(body => body.id === movingId)!;
    expect(fixedBefore).toBeTruthy();
    expect(movingBefore).toBeTruthy();
    expect(movingBefore.paramsMm).not.toEqual(fixedBefore.paramsMm);
    const angleBefore = await measureAngle(window, movingId, fixedId);
    expect(angleBefore).toBeCloseTo(0, 7);

    await openProperties(window);
    const panel = window.getByTestId("assembly-mate-panel");
    await expect(panel).toBeVisible();
    await panel.getByLabel("Tipo vincolo").selectOption("angle");
    await panel.getByLabel("Istanza da vincolare").selectOption(movingId);
    await panel.getByLabel("Istanza fissata").selectOption(fixedId);

    await selectFace(window, movingId);
    await panel.getByRole("button", { name: "Acquisisci geometria mobile" }).click();
    await expect(panel.getByText("Mobile: piano")).toBeVisible();
    await selectFace(window, fixedId);
    await panel.getByRole("button", { name: "Acquisisci geometria fissa" }).click();
    await expect(panel.getByText("Fissa: piano")).toBeVisible();
    await panel.getByLabel("Angolo gradi").fill("30°");

    const createMate = panel.getByRole("button", { name: "Crea accoppiamento" });
    await expect(createMate).toBeEnabled();
    await createMate.click();
    await expect.poll(async () => (await snapOf(window)).revision, { timeout: 30_000 }).toBe(beforeMate.revision + 1);
    const afterMate = await snapOf(window);
    const angleAfter = await measureAngle(window, movingId, fixedId);
    expect(angleAfter).toBeCloseTo(30, 7);
    expect(afterMate.bodies.find(body => body.id === fixedId)?.paramsMm).toEqual(fixedBefore.paramsMm);
    evidence = { ...evidence, constraintCreation: "AssemblyMatePanel controls", revision: {
      before: beforeMate.revision, after: afterMate.revision, delta: afterMate.revision - beforeMate.revision,
    }, angleDeg: { before: angleBefore, after: angleAfter }, fixedParamsMm: fixedBefore.paramsMm };

    await window.getByRole("button", { name: "Undo" }).click();
    await expect.poll(() => measureAngle(window, movingId, fixedId), { timeout: 30_000 }).toBeCloseTo(0, 7);
    const angleUndone = await measureAngle(window, movingId, fixedId);
    expect(angleUndone).toBeCloseTo(0, 7);
    const undone = await snapOf(window);
    expect(undone.bodies.find(body => body.id === fixedId)?.paramsMm).toEqual(fixedBefore.paramsMm);

    await window.getByRole("button", { name: "Redo" }).click();
    await expect.poll(() => measureAngle(window, movingId, fixedId), { timeout: 30_000 }).toBeCloseTo(30, 7);
    const angleRedone = await measureAngle(window, movingId, fixedId);
    expect(angleRedone).toBeCloseTo(30, 7);
    const redone = await snapOf(window);
    expect(redone.bodies.find(body => body.id === fixedId)?.paramsMm).toEqual(fixedBefore.paramsMm);

    await window.evaluate(file => (window as unknown as { __kreoda_test: { saveIcad: (path: string) => Promise<unknown> } }).__kreoda_test.saveIcad(file), saved);
    await window.getByRole("button", { name: "Undo" }).click();
    await expect.poll(() => measureAngle(window, movingId, fixedId), { timeout: 30_000 }).toBeCloseTo(0, 7);
    const angleAfterSaveUndo = await measureAngle(window, movingId, fixedId);
    expect(angleAfterSaveUndo).toBeCloseTo(0, 7);
    await window.evaluate(file => (window as unknown as { __kreoda_test: { openIcad: (path: string) => Promise<unknown> } }).__kreoda_test.openIcad(file), saved);
    const reopened = await snapOf(window);
    const angleReopened = await measureAngle(window, movingId, fixedId);
    expect(angleReopened).toBeCloseTo(30, 7);
    expect(reopened.bodies.find(body => body.id === fixedId)?.paramsMm).toEqual(fixedBefore.paramsMm);
    evidence = { ...evidence, angleDeg: { before: angleBefore, after: angleAfter, undo: angleUndone, redo: angleRedone,
      savedThenUndo: angleAfterSaveUndo, reopened: angleReopened },
      fixedParamsMm: fixedBefore.paramsMm, reopenedFixedParamsMm: reopened.bodies.find(body => body.id === fixedId)?.paramsMm };
    const proofPath = testInfo.outputPath("assembly-angle-native-proof.json");
    fs.mkdirSync(path.dirname(proofPath), { recursive: true });
    fs.writeFileSync(proofPath, JSON.stringify(evidence, null, 2));
    await testInfo.attach("assembly-angle-native-proof.json", { path: proofPath, contentType: "application/json" });
  } finally {
    await app?.close().catch(() => {});
    removeProfile(profile);
  }
});
