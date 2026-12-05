import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boot, openMore, snapOf } from "./helpers";

async function newSurfaceId(window: Page, before: Set<string>, type: string): Promise<string> {
  const found = (await snapOf(window)).bodies.find(body => body.type === type && !before.has(body.id));
  if (!found) throw new Error(`created ${type} was missing from the native snapshot`);
  return found.id;
}

function surfaceMeshVolume(window: Page, featureId: string): Promise<number> {
  return window.evaluate(id => (window as unknown as {
    __kreoda_test: { surfaceMeshVolumeE2E: (id: string) => Promise<number> };
  }).__kreoda_test.surfaceMeshVolumeE2E(id), featureId);
}

test("surface loft → sew → solid follows Desktop UI and survives save/open", async () => {
  test.setTimeout(180000);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "phase15-surface-loft-sew-"));
  const saved = path.join(profile, "surface-loft-sew.icad");
  let app: Awaited<ReturnType<typeof boot>>["app"] | undefined;
  try {
    const session = await boot({
      KREODA_BACKGROUND_TEST: "1",
      KREODA_RECOVERY_DIR: profile,
      KREODA_SESSION_PORT: "",
      KREODA_SESSION_TOKEN: "",
    }, [`--user-data-dir=${profile}`]);
    app = session.app;
    const { window } = session;
    const fixture = await window.evaluate(() => (window as unknown as {
      __kreoda_test: { surfaceLoftSewFixtureE2E: () => Promise<{
        loftBottom: string; loftTop: string; capBottom: string; capTop: string;
      }> };
    }).__kreoda_test.surfaceLoftSewFixtureE2E());
    await expect.poll(async () => (await snapOf(window)).sketches.length, { timeout: 30000 }).toBe(4);

    await openMore(window);
    await window.getByTestId("surface-tools-button").click();
    const operation = window.getByTestId("surface-operation");
    await expect(operation).toBeVisible();

    await operation.selectOption("CreateSurfaceLoft");
    for (const id of [fixture.loftBottom, fixture.loftTop]) {
      await window.getByTestId("surface-loft-add-source").selectOption(id);
      await window.getByTestId("surface-loft-add").click();
    }
    await expect(window.getByTestId("surface-loft-item-0")).toBeVisible();
    await expect(window.getByTestId("surface-loft-item-1")).toBeVisible();
    const beforeLoft = new Set((await snapOf(window)).bodies.map(body => body.id));
    await window.getByTestId("surface-create").click();
    await expect.poll(async () => (await snapOf(window)).bodies.some(body => body.type === "SurfaceLoft" && !beforeLoft.has(body.id)), { timeout: 60000 }).toBe(true);
    const loftId = await newSurfaceId(window, beforeLoft, "SurfaceLoft");

    const caps: string[] = [];
    for (const sketchId of [fixture.capBottom, fixture.capTop]) {
      await operation.selectOption("CreateSurfaceExtrude");
      await window.getByTestId("surface-sketch-source").selectOption(sketchId);
      const beforeCap = new Set((await snapOf(window)).bodies.map(body => body.id));
      await window.getByTestId("surface-create").click();
      await expect.poll(async () => (await snapOf(window)).bodies.some(body => body.type === "SurfaceExtrude" && !beforeCap.has(body.id)), { timeout: 60000 }).toBe(true);
      caps.push(await newSurfaceId(window, beforeCap, "SurfaceExtrude"));
    }

    await operation.selectOption("CreateSurfaceSew");
    for (const id of [loftId, ...caps]) {
      await window.getByTestId("surface-sew-add-source").selectOption(id);
      await window.getByTestId("surface-sew-add").click();
    }
    await expect(window.getByTestId("surface-sew-item-2")).toBeVisible();
    const beforeShell = new Set((await snapOf(window)).bodies.map(body => body.id));
    await window.getByTestId("surface-create").click();
    await expect.poll(async () => (await snapOf(window)).bodies.some(body => body.type === "SurfaceSew" && !beforeShell.has(body.id)), { timeout: 60000 }).toBe(true);
    const shellId = await newSurfaceId(window, beforeShell, "SurfaceSew");
    await window.evaluate(id => (window as unknown as { __kreoda_test: { loadDetailedMesh: (featureId: string) => Promise<unknown> } }).__kreoda_test.loadDetailedMesh(id), shellId);
    const shell = (await snapOf(window)).bodies.find(body => body.id === shellId)!;
    // Surface feature summaries intentionally omit the solid-volume field.
    expect(shell.volumeMm3).toBeUndefined();
    expect(await surfaceMeshVolume(window, shellId)).toBe(0);
    expect(shell.faces).toHaveLength(6);
    expect(shell.triangles).toBeGreaterThan(0);
    await expect(window.getByTestId("surface-status")).toHaveText("Surface created.");

    await window.getByTestId("surface-make-solid").check();
    const beforeSolid = new Set((await snapOf(window)).bodies.map(body => body.id));
    await window.getByTestId("surface-create").click();
    await expect.poll(async () => (await snapOf(window)).bodies.filter(body => body.type === "SurfaceSewnSolid").length, { timeout: 60000 }).toBe(1);
    const solidId = await newSurfaceId(window, beforeSolid, "SurfaceSewnSolid");
    await window.evaluate(id => (window as unknown as { __kreoda_test: { loadDetailedMesh: (featureId: string) => Promise<unknown> } }).__kreoda_test.loadDetailedMesh(id), solidId);
    let solid = (await snapOf(window)).bodies.find(body => body.id === solidId)!;
    expect(solid.volumeMm3).toBeCloseTo(2000, 6);
    expect(await surfaceMeshVolume(window, solidId)).toBeCloseTo(2000, 6);
    expect(solid.faces).toHaveLength(6);
    expect(solid.triangles).toBeGreaterThan(0);
    await expect(window.getByTestId("surface-status")).toHaveText("Solid created.");

    await window.evaluate(() => (window as unknown as { __kreoda_test: { configurationE2E: { undo: () => Promise<void> } } }).__kreoda_test.configurationE2E.undo());
    await expect.poll(async () => (await snapOf(window)).bodies.filter(body => body.type === "SurfaceSewnSolid").length).toBe(0);
    await window.evaluate(() => (window as unknown as { __kreoda_test: { configurationE2E: { redo: () => Promise<void> } } }).__kreoda_test.configurationE2E.redo());
    await expect.poll(async () => (await snapOf(window)).bodies.filter(body => body.type === "SurfaceSewnSolid").length).toBe(1);

    await window.evaluate(file => (window as unknown as { __kreoda_test: { saveIcad: (p: string) => Promise<unknown> } }).__kreoda_test.saveIcad(file), saved);
    await window.evaluate(file => (window as unknown as { __kreoda_test: { openIcad: (p: string) => Promise<unknown> } }).__kreoda_test.openIcad(file), saved);
    for (const id of [shellId, solidId]) {
      await window.evaluate(featureId => (window as unknown as { __kreoda_test: { loadDetailedMesh: (id: string) => Promise<unknown> } }).__kreoda_test.loadDetailedMesh(featureId), id);
    }
    const reopened = await snapOf(window);
    const reopenedShell = reopened.bodies.find(body => body.id === shellId)!;
    solid = reopened.bodies.find(body => body.id === solidId)!;
    expect(reopened.bodies.filter(body => body.type === "SurfaceSewnSolid")).toHaveLength(1);
    expect(reopenedShell.volumeMm3).toBeUndefined();
    expect(await surfaceMeshVolume(window, shellId)).toBe(0);
    expect(reopenedShell.faces).toHaveLength(6);
    expect(reopenedShell.triangles).toBeGreaterThan(0);
    expect(solid.volumeMm3).toBeCloseTo(2000, 6);
    expect(solid.triangles).toBeGreaterThan(0);
  } finally {
    try { await app?.close(); }
    finally { fs.rmSync(profile, { recursive: true, force: true }); }
  }
});
