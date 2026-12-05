import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { CoreMeshData } from "@kreoda/protocol";
import type { FeatureSummary } from "../src/ipc/coreClient";

const calls = vi.hoisted(() => [] as string[]);

vi.mock("../src/viewport/CadViewport", () => ({
  CadViewport: class {
    constructor() { calls.push("construct"); }
    syncMeshes = vi.fn(() => calls.push("syncMeshes"));
    frameAll = vi.fn(() => calls.push("frameAll"));
    setHover = vi.fn();
    setSelected = vi.fn();
    setSharedTargets = vi.fn();
    setSection = vi.fn();
    setZebra = vi.fn();
    setCurvature = vi.fn();
    setPickMode = vi.fn();
    syncReferencePlanes = vi.fn();
    syncDatums = vi.fn();
    syncSketchProjections = vi.fn();
    beginSurfacePointPick = vi.fn(() => Promise.resolve(null));
    beginSurfaceEdgePick = vi.fn(() => Promise.resolve(null));
    cancelSurfacePick = vi.fn();
    cancelReferenceMeasure = vi.fn();
    dispose = vi.fn();
  },
}));

import { Viewport } from "../src/components/Viewport";
import { syncOpenedDocument } from "../src/model/sync";
import { coreClient } from "../src/ipc/coreClient";
import { useDocumentUiStore } from "../src/stores";

const feature: FeatureSummary = {
  featureId: "opened-box", type: "Box", paramsMm: [10, 10, 10], volumeMm3: 1000,
  dependsOn: [], refExtra: "", expressions: {},
};

const mesh: CoreMeshData = {
  revision: 1, volumeMm3: 1000, bboxMm: [100, 200, 300, 110, 210, 310], triangleCount: 1,
  positions: new Float32Array([100, 200, 300, 110, 200, 300, 100, 210, 300]),
  normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
  indices: new Uint32Array([0, 1, 2]), faces: [], edges: [], edgeVertices: new Float32Array(),
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  coreClient.documentId = "doc-phase1";
});

beforeEach(() => { calls.length = 0; });

describe("open-document viewport framing", () => {
  it("syncs opened meshes before framing once, then leaves later edits to the user", async () => {
    coreClient.documentId = "opened-document";
    vi.spyOn(coreClient, "requestMesh").mockResolvedValue(mesh);
    render(<Viewport />);
    calls.length = 0;

    await act(async () => syncOpenedDocument([feature], 1, []));

    expect(calls.slice(-2)).toEqual(["syncMeshes", "frameAll"]);
    const initialFrames = calls.filter(call => call === "frameAll").length;
    const state = useDocumentUiStore.getState();
    await act(async () => state.upsertMesh(feature.featureId, { ...mesh, revision: 2 }, 2, state.epoch));
    expect(calls.filter(call => call === "frameAll")).toHaveLength(initialFrames);
  });

  it("keeps open framing pending until viewport mounts from Home", async () => {
    coreClient.documentId = "recent-document";
    vi.spyOn(coreClient, "requestMesh").mockResolvedValue(mesh);
    await act(async () => syncOpenedDocument([feature], 1, []));
    const state = useDocumentUiStore.getState();
    // A repeated session hydration can beat the viewport's mount from Home.
    state.replaceAllMeshes({ [feature.featureId]: mesh }, 1, state.epoch);
    calls.length = 0;

    render(<Viewport />);

    expect(calls.slice(-2)).toEqual(["syncMeshes", "frameAll"]);
    await act(async () => state.replaceAllMeshes({ [feature.featureId]: mesh }, 1, state.epoch));
    expect(calls.filter(call => call === "frameAll")).toHaveLength(1);
  });

  it("does not frame a document opened without meshes when first edit adds one", async () => {
    coreClient.documentId = "empty-document";
    await act(async () => syncOpenedDocument([], 0, []));
    render(<Viewport />);
    calls.length = 0;

    const state = useDocumentUiStore.getState();
    await act(async () => {
      state.setFeatures([feature], 1, state.epoch);
      state.upsertMesh(feature.featureId, mesh, 1, state.epoch);
    });

    expect(calls).toContain("syncMeshes");
    expect(calls).not.toContain("frameAll");
  });
});
