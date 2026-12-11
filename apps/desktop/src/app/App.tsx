import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { CommandType, type CoreMeshData, type SketchModel } from "@kreoda/protocol";
import { HomeScreen } from "../components/home/HomeScreen";
import { openDocument, openDocumentAtPath, saveDocument } from "../components/workspace/WorkspaceActions";
import { PluginsDialog } from "../components/PluginsDialog";
import { ReferenceDialog } from "../components/ReferenceDialog";
import { ReferenceGeometryPanel } from "../components/workspace/ReferenceGeometryPanel";
import { InstanceDialog } from "../components/InstanceDialog";
import { MirrorDialog } from "../components/MirrorDialog";
import { BodyPatternDialog } from "../components/BodyPatternDialog";
import { CircularPatternDialog } from "../components/CircularPatternDialog";
import { shouldShowOnboarding } from "../components/Onboarding";
import { SketchEditor, defaultRectModel } from "../components/SketchEditor";
import { ExtrudeDialog } from "../components/ExtrudeDialog";
import { HoleDialog } from "../components/HoleDialog";
import { DressUpDialog } from "../components/DressUpDialog";
import { ShellDialog } from "../components/ShellDialog";
import { TemplateDialog } from "../components/TemplateDialog";
import { SettingsDialog } from "../components/SettingsDialog";
import {
  AddPrimitiveDialog,
  type PrimitiveKind,
} from "../components/AddPrimitiveDialog";
import { useDocumentUiStore, useSelectionStore } from "../stores";
import { coreClient } from "../ipc/coreClient";
import {
  loadPlugin,
  loadPluginsFromHost,
  runPluginCommand,
  unloadPlugin,
} from "../plugins/loader";
import {
  addReferencePlane,
  reloadReferences,
  calibrateSize,
  updateReferencePlane,
  useReferenceStore,
} from "../reference/store";
import {
  AUTOSAVE_MS,
  autosaveNow,
  discardRecovery,
  markDocumentClean,
  recoveryAvailable,
  restoreRecovery,
} from "../recovery/autosave";
import { executeCommand } from "../commands/execute";
import { bindOpenedSessionRefresh, pullFeatureMesh, syncFromCoreList, syncOpenedDocument, syncSketchProjectionMutation, updateFeatureSummary } from "../model/sync";
import { createSessionUpdateQueue } from "../model/session-update-queue";
import { useSharedTargetStore } from "../model/shared-targets";
import type { FeatureSummary, SketchSummary } from "../ipc/coreClient";
import {
  faceScreenPoint,
  viewportViewDir,
  viewportRenderStats,
  viewportMeshIdentity,
  viewportSectionGeometryDiagnostics,
  viewportProjectPoint,
  viewportSketchProjectionSummary,
  viewportSharedTargetSummary,
} from "../viewport/viewportHandle";

/** Minimal workspace shell (UX-1): viewport-first, floating docks. */
// The CAD workspace (viewport + three + docks) is the heavy half of the
// bundle: it loads on demand so the home screen paints instantly, and is
// prefetched on idle right after so entering feels instant too.
const WorkspaceChrome = lazy(() =>
  import("../components/workspace/WorkspaceChrome").then((m) => ({
    default: m.WorkspaceChrome,
  })),
);
function prefetchWorkspace(): void {
  try {
    const w = window as unknown as {
      requestIdleCallback?: (c: () => void) => number;
    };
    const load = (): void => {
      void import("../components/workspace/WorkspaceChrome");
    };
    if (typeof w.requestIdleCallback === "function") w.requestIdleCallback(load);
    else setTimeout(load, 1500);
  } catch {
    // Prefetch is best-effort; entering the workspace loads it regardless.
  }
}
export function App() {
  const { setCoreStatus } = useDocumentUiStore();
  const features = useDocumentUiStore((s) => s.features);
  const sketches = useDocumentUiStore((s) => s.sketches);
  const [crashed, setCrashed] = useState<number | null>(null);  // Crash recovery (Phase 8): autosave snapshot from a previous session.
  const [showRecovery, setShowRecovery] = useState(false);
  // Crash bundle (§61): where the last saved bundle went (shown, not stored).
  const [bundlePath, setBundlePath] = useState<string | null>(null);
  // Explicit opt-in to attach the full model summary (redacted by default).
  const [bundleFullModel, setBundleFullModel] = useState(false);
  // Ref mirror: saveCrashBundle is captured once by the test-hook effect.
  const bundleFullModelRef = useRef(false);
  useEffect(() => {
    bundleFullModelRef.current = bundleFullModel;
  }, [bundleFullModel]);
  // Signed update available (Phase 8 §61; only ever set via main process).
  const [updateVersion, setUpdateVersion] = useState<string | null>(null);
  // Prefetch the lazy workspace chunk on idle so first entry feels instant.
  useEffect(() => {
    prefetchWorkspace();
  }, []);

  const saveCrashBundle = async (): Promise<{
    path: string;
    bytes: number;
    preview: string;
  }> => {
    const hook = (
      window as unknown as { __kreoda_test: { snapshot: () => unknown } }
    ).__kreoda_test;
    const payload = JSON.stringify({
      snapshot: hook.snapshot(),
      coreVersion: useDocumentUiStore.getState().coreVersion,
    });
    const result = await window.kreoda.crashBundle(
      payload,
      bundleFullModelRef.current,
    );
    setBundlePath(result.path);
    return result;
  };
  const [adding, setAdding] = useState<PrimitiveKind | null>(null);
  const [editingSketch, setEditingSketch] = useState<string | null>(null);
  const [extruding, setExtruding] = useState(false);
  const [holing, setHoling] = useState(false);
  const [dressUp, setDressUp] = useState<"fillet" | "chamfer" | null>(null);
  const [shelling, setShelling] = useState(false);
  const [showPlugins, setShowPlugins] = useState(false);
  const [showReference, setShowReference] = useState(false);
  const [showReferenceGeometry, setShowReferenceGeometry] = useState(false);
  const [showInstance, setShowInstance] = useState(false);
  const [showMirror, setShowMirror] = useState(false);
  const [showBodyPattern, setShowBodyPattern] = useState(false);
  const [showCircularPattern, setShowCircularPattern] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  // Drawers are closed by default (UX-1): capabilities on demand, never
  // permanently docked.
  const [projectOpen, setProjectOpen] = useState(false);
  const [propsOpen, setPropsOpen] = useState(false);
  const [surfaceOpen, setSurfaceOpen] = useState(false);
  // Home (§home): schermata principale all'avvio (vedi riferimento UI/home.png).
  // Il workspace CAD si apre da qui (Nuovo/Importa/recenti/orbit/nav).
  const [view, setView] = useState<"home" | "workspace">("home");
  const enterWorkspace = (): void => setView("workspace");
  // First-run onboarding (§56): shown over an empty document until dismissed.
  const [showOnboarding, setShowOnboarding] = useState<boolean>(() =>
    shouldShowOnboarding(),
  );

  // Once the first solid exists the empty-state overlay must go, whatever
  // created it (toolbar, palette, AI, recovery).
  const hasModel = features.length > 0 || sketches.length > 0;
  useEffect(() => {
    if (hasModel) setShowOnboarding(false);
  }, [hasModel]);

  useEffect(() => {
    let cancelled = false;
    const checkRecovery = (): void => {
      recoveryAvailable()
        .then((found) => {
          if (!cancelled && found) setShowRecovery(true);
        })
        .catch(() => {});
    };
    const refresh = (): void => {
      coreClient
        .getCoreInfo()
        .then((info) => {
          if (!cancelled) {
            setCoreStatus(true, info.coreVersion);
            setCrashed(null);
          }
        })
        .catch(() => {
          if (!cancelled) setCoreStatus(false, null);
        });
    };
    refresh();
    // A recovery file at boot means the previous session kept unsaved work.
    checkRecovery();
    const offCrash = window.kreoda?.onCoreCrashed?.((info) => {
      useSharedTargetStore.getState().reset();
      setCrashed(info.code);
      setCoreStatus(false, null);
      // A drag owns solved preview coordinates from the dead engine. Unmount
      // it before pointer-up can commit that draft into the recovered document.
      setEditingSketch(null);
    });
    // Post-crash restart brings an EMPTY engine: the autosave (written by
    // the interval before the crash) is the way back — re-check it.
    const offRestart = window.kreoda?.onCoreRestarted?.(() => {
      refresh();
      checkRecovery();
    });
    const offUpdate = window.kreoda?.onUpdateAvailable?.((info) => {
      if (!cancelled) setUpdateVersion(info.version);
    });
    return () => {
      cancelled = true;
      offCrash?.();
      offRestart?.();
      offUpdate?.();
    };
  }, [setCoreStatus]);

  // Autosave heart-beat (silent; failures retry next tick).
  useEffect(() => {
    const timer = setInterval(() => {
      autosaveNow().catch(() => {});
    }, AUTOSAVE_MS);
    return () => clearInterval(timer);
  }, []);

  // Plugin auto-load (§47): host dir sources spawn sandboxed workers.
  // Fire-and-forget per file; failures log, never block boot.
  useEffect(() => {
    loadPluginsFromHost().catch(() => {});
  }, []);

  // Apply authoritative patches and recovery in one ordered chain.
  useEffect(() => {
    const updates = createSessionUpdateQueue({
      context: () => useDocumentUiStore.getState(),
      fetchSnapshot: () => window.kreoda.sessionSnapshot(),
      commit: async (model, changedMeshIds, switched) => {
        if (switched) {
          useDocumentUiStore.getState().resetDocument(model.documentId);
          coreClient.documentId = model.documentId;
        }
        const epoch = useDocumentUiStore.getState().epoch;
        if (switched || useReferenceStore.getState().loadError) {
          await reloadReferences(() => coreClient.readReferences(model.documentId));
          if (useDocumentUiStore.getState().epoch !== epoch) return;
        }
        await syncFromCoreList(
          model.features as unknown as FeatureSummary[], model.revision,
          model.sketches as unknown as SketchSummary[], changedMeshIds,
          model.datums as import("@kreoda/protocol").DatumDescriptor[] ?? [],
        );
        const viewIsCurrent = () => {
          const current = useDocumentUiStore.getState();
          return current.epoch === epoch && current.documentId === model.documentId && current.revision === model.revision;
        };
        if (!viewIsCurrent()) return;
        useSharedTargetStore.getState().setContext(model);
        // Remote commits have no renderer command reply carrying the undo depths.
        await coreClient.getCoreInfo(viewIsCurrent).catch((error: unknown) => {
          if (viewIsCurrent()) console.warn("[session] history refresh failed", error);
        });
      },
      onError: (error) => console.warn("[session] delta apply failed", error),
    });
    const off = window.kreoda?.onSessionDelta?.((delta) => { void updates.push(delta); });
    const offSelection = window.kreoda?.onSessionSelection?.(event => {
      const targets = useSharedTargetStore.getState();
      targets.receive(event);
      // New/open/edit deltas normally establish context. A target arriving
      // first requests one authoritative snapshot instead of racing boot.
      if (!targets.context) void updates.refresh();
    });
    const unbindOpen = bindOpenedSessionRefresh(updates.refreshAndVerify);
    const offRestart = window.kreoda?.onCoreRestarted?.(() => {
      useSharedTargetStore.getState().reset();
      // The restarted core is empty under the bootstrap document identity.
      coreClient.documentId = "doc-phase1";
      void updates.refresh();
    });
    return () => {
      updates.dispose();
      unbindOpen();
      off?.();
      offSelection?.();
      useSharedTargetStore.getState().reset();
      offRestart?.();
    };
  }, []);

  useEffect(() => {
    // Read-only diagnostics hook for E2E + support bundles (§49–§50).
    // No Node/fs access — store summary only.
    (
      window as unknown as {
        __kreoda_test?: unknown;
      }
    ).__kreoda_test = {
      openWorkspace: () => setView("workspace"),
      meshIdentity: (featureId: string) => viewportMeshIdentity(featureId),
      snapshot: () => {
        const s = useDocumentUiStore.getState();
        return {
          revision: s.revision,
          references: useReferenceStore.getState().planes,
          datums: s.datums,
          selectedIds: useSelectionStore.getState().selectedIds,
          sharedTarget: viewportSharedTargetSummary(),
          sketches: s.sketches.map((k) => ({
            id: k.featureId,
            planeKind: k.planeKind,
            plane: k.plane,
            modelPlane: k.model?.plane,
            supportRef: k.supportRef,
            points: k.points,
            lines: k.lines,
            circles: k.circles,
            arcs: k.model?.arcs?.length ?? 0,
            constraints: k.constraints,
            projectionGroups: k.projectionGroups ?? [],
            geometryCurrent: k.geometryCurrent,
            status: k.status,
            error: k.error,
            blockingSourceIds: k.blockingSourceIds ?? [],
          })),
          bodies: s.features.map((f) => {
            const mesh = s.meshes[f.featureId];
            return {
              id: f.featureId,
              type: f.type,
              paramsMm: f.paramsMm,
              ...(f.volumeMm3 !== undefined ? { volumeMm3: f.volumeMm3 } : {}),
              geometryCurrent: f.geometryCurrent,
              status: f.status,
              error: f.error,
              blockingSourceIds: f.blockingSourceIds ?? [],
              expressions: f.expressions ?? {},
              triangles: mesh ? mesh.indices.length / 3 : -1,
              faces: mesh ? mesh.faces.map((r) => r.persistentFaceId) : [],
              edgeCount: mesh ? mesh.edges.length : -1,
            };
          }),
          // Slice 4 tip flow: authoritative Body projection (derived from
          // the canonical feature list — no core wire change, see
          // buildBodies). `tips` are the rendered scene contents (= mesh
          // map keys); `treeBodies` carry id/history/tip for the tree.
          tips: s.bodies.map((b) => b.tipFeatureId),
          treeBodies: s.bodies.map((b) => ({
            id: b.bodyId,
            history: [...b.history],
            tip: b.tipFeatureId,
          })),
        };
      },
      // Same privilege as the preload invoke API (no new capability):
      // drives the real Save/Open path for E2E round-trip checks.
      saveIcad: async (path: string) => {
        await coreClient.saveDocument(path);
        return (
          window as unknown as { __kreoda_test: { snapshot: () => unknown } }
        ).__kreoda_test.snapshot();
      },
      // Native-only configuration diagnostics, same IPC authority as the UI.
      configurationE2E: {
        query: () => coreClient.queryConfigurations(),
        define: (name: string, overrides: Record<string, Record<string, number>>) =>
          coreClient.configurationCommand(40, { name, overrides }),
        activate: async (name: string) => {
          await coreClient.configurationCommand(41, { name });
          const result = await coreClient.requestSnapshot();
          await syncFromCoreList(result.features, result.revision, result.sketches, null, result.datums);
        },
        undo: async () => {
          const result = await coreClient.undo();
          await syncFromCoreList(result.features, result.revision, result.sketches, null, result.datums);
        },
        redo: async () => {
          const result = await coreClient.redo();
          await syncFromCoreList(result.features, result.revision, result.sketches, null, result.datums);
        },
      },
      outwardFacePushE2E: async (owner: string, persistentFaceId: string, distanceMm: number) => {
        const role = persistentFaceId.startsWith(`${owner}:`) ? persistentFaceId.slice(owner.length + 1) : "";
        if (!role || /(?:^|[.:])(?:face|edge)\[\d+\]/.test(role)) throw Error("nonpersistent face selection");
        const before = await coreClient.requestFaceInfo(owner, role);
        if (!before.normal.every(Number.isFinite)) throw Error("face frame invalid");
        await coreClient.createOutwardFacePush(owner, role, distanceMm);
        const snapshot = await coreClient.requestSnapshot();
        await syncFromCoreList(snapshot.features, snapshot.revision, snapshot.sketches, null, snapshot.datums);
      },
      inwardFacePocketE2E: async (owner: string, persistentFaceId: string, distanceMm: number) => {
        const role = persistentFaceId.startsWith(`${owner}:`) ? persistentFaceId.slice(owner.length + 1) : "";
        if (!role || /(?:^|[.:])(?:face|edge)\[\d+\]/.test(role)) throw Error("nonpersistent face selection");
        const before = await coreClient.requestFaceInfo(owner, role);
        if (!before.normal.every(Number.isFinite)) throw Error("face frame invalid");
        await coreClient.createInwardFacePocket(owner, role, distanceMm);
        const snapshot = await coreClient.requestSnapshot();
        await syncFromCoreList(snapshot.features, snapshot.revision, snapshot.sketches, null, snapshot.datums);
      },
      surfaceFaceThickenE2E: async (owner: string, persistentFaceId: string, thicknessMm: number) => {
        const role = persistentFaceId.startsWith(`${owner}:`) ? persistentFaceId.slice(owner.length + 1) : "";
        if (!role || /(?:^|[.:])(?:face|edge)\[\d+\]/.test(role)) throw Error("nonpersistent face selection");
        const frame = await coreClient.requestFaceInfo(owner, role);
        if (!frame.normal.every(Number.isFinite)) throw Error("face frame invalid");
        await coreClient.createSurfaceFaceThicken(owner, role, thicknessMm);
        const snapshot = await coreClient.requestSnapshot();
        await syncFromCoreList(snapshot.features, snapshot.revision, snapshot.sketches, null, snapshot.datums);
      },
      draftAnalysisE2E: (featureId: string, pullDirection: [number, number, number]) =>
        coreClient.measureDraftAngles({ featureId, pullDirection }),
      assemblyMateE2E: {
        instance: async (targetId: string, txMm: number, tyMm: number, tzMm: number) => {
          const created = await coreClient.createInstance({ targetId, txMm, tyMm, tzMm });
          const snapshot = await coreClient.requestSnapshot();
          await syncFromCoreList(snapshot.features, snapshot.revision, snapshot.sketches, null, snapshot.datums);
          return created.featureId;
        },
        ground: async (movingId: string) => {
          await coreClient.defineAssemblyConstraint({ constraintId: `test-ground-${movingId}`, kind: "ground", movingId });
          const snapshot = await coreClient.requestSnapshot();
          await syncFromCoreList(snapshot.features, snapshot.revision, snapshot.sketches, null, snapshot.datums);
        },
        coincident: async (movingId: string, fixedId: string) => {
          await coreClient.defineAssemblyConstraint({ constraintId: `test-coincident-${movingId}`, kind: "coincident", movingId, fixedId });
          const snapshot = await coreClient.requestSnapshot();
          await syncFromCoreList(snapshot.features, snapshot.revision, snapshot.sketches, null, snapshot.datums);
        },
      },
      openIcad: async (path: string) => {
        const { features: list, sketches, datums, revision } =
          await coreClient.openDocument(path);
        // Document replacement = new epoch (C5): the core revision resets
        // on fresh baselines, so staleness guards key lineage, not numbers.
        await syncOpenedDocument(list, revision, sketches, datums);
        markDocumentClean();
        return (
          window as unknown as { __kreoda_test: { snapshot: () => unknown } }
        ).__kreoda_test.snapshot();
      },
      // Crash-recovery E2E: drive the same routine the interval uses.
      autosaveNow: () => autosaveNow(),
      loadDetailedMesh: async (featureId: string) => {
        const s = useDocumentUiStore.getState();
        const mesh = await coreClient.requestMesh(featureId, 2);
        useDocumentUiStore.getState().upsertMesh(featureId, mesh, s.revision, s.epoch);
        return (window as unknown as { __kreoda_test: { snapshot: () => unknown } }).__kreoda_test.snapshot();
      },
      surfaceMeshVolumeE2E: async (featureId: string) => (await coreClient.requestMesh(featureId, 2)).volumeMm3,
      viewportRenderStats,
      projectionRenderSummary: viewportSketchProjectionSummary,
      // Crash-bundle E2E: same path as the banner button (works anytime).
      crashBundle: () => saveCrashBundle(),
      // Plugin E2E: register from source + run without touching the host dir.
      loadPluginSource: async (source: string) => {
        return loadPlugin(source, "<e2e>");
      },
      unloadPlugin: async (id: string) => unloadPlugin(id),
      runPlugin: async (pluginId: string, commandId: string, params: unknown) => {
        return runPluginCommand(pluginId, commandId, params);
      },
      // Reference E2E: inject planes + calibrate without native dialogs.
      addReference: async (dataUrl: string, imageW: number, imageH: number) => {
        return addReferencePlane({
          name: "<e2e>",
          dataUrl,
          imageW,
          imageH,
        });
      },
      calibrateReference: async (
        id: string,
        p1: [number, number],
        p2: [number, number],
        realMm: number,
      ) => {
        const plane = useReferenceStore
          .getState()
          .planes.find((p) => p.id === id);
        if (!plane) throw new Error("no such reference plane");
        const size = calibrateSize(
          plane.imageW,
          plane.imageH,
          p1,
          p2,
          realMm,
        );
        updateReferencePlane(id, {
          widthMm: size.widthMm,
          heightMm: size.heightMm,
          mmPerPx: size.mmPerPx,
        });
        return useReferenceStore
          .getState()
          .planes.find((p) => p.id === id);
      },
      // Phase 2 topology acceptance: persistent face pick + typed dimension
      // edit through the real core path (not store-only shortcuts).
      selectFace: (featureId: string, role: string) => {
        const id = `${featureId}:${role}`;
        useSelectionStore.getState().select(id, false);
        return (
          window as unknown as { __kreoda_test: { snapshot: () => unknown } }
        ).__kreoda_test.snapshot();
      },
      // Phase 10 golden-A: persistent edge pick (fillet/chamfer acceptance).
      selectEdge: (featureId: string, edgeSuffix: string) => {
        const id = `${featureId}:${edgeSuffix}`;
        useSelectionStore.getState().select(id, false);
        return (
          window as unknown as { __kreoda_test: { snapshot: () => unknown } }
        ).__kreoda_test.snapshot();
      },
      // UX-2 two-body acceptance: additive multi-select (the tree and the
      // viewport only single-select; Ctrl+click is not deterministic in E2E).
      selectMany: (ids: string[]) => {
        const sel = useSelectionStore.getState();
        sel.clear();
        for (const id of ids) sel.select(id, true);
        return (
          window as unknown as { __kreoda_test: { snapshot: () => unknown } }
        ).__kreoda_test.snapshot();
      },
      setParam: async (featureId: string, paramName: string, valueMm: number) => {
        const updated = await coreClient.setFeatureParameter(
          featureId,
          paramName,
          valueMm,
        );
        if (!("positions" in updated)) {
          // C2: same full-list sync as execute.ts (expressions move others).
          const list = (updated as { features?: { featureId: string; type: string; paramsMm: number[]; volumeMm3: number; dependsOn: string[]; refExtra: string; expressions: Record<string, string> }[] }).features;
          if (list && list.length > 0) {
            const sketches = (updated as { sketches?: { featureId: string; planeKind: string; points: number; lines: number; circles: number; constraints: number }[] }).sketches ?? [];
            await syncFromCoreList(list, updated.revision, sketches);
          } else {
            await pullFeatureMesh(featureId, updated.revision);
            updateFeatureSummary(
              featureId,
              {
                paramsMm: updated.paramsMm,
                volumeMm3: updated.volumeMm3,
                expressions: updated.expressions ?? {},
              },
              updated.revision,
            );
          }
        }
        return (
          window as unknown as { __kreoda_test: { snapshot: () => unknown } }
        ).__kreoda_test.snapshot();
      },
      faceScreenPoint: (featureId: string, role: string) =>
        faceScreenPoint(featureId, role),
      sectionGeometryDiagnostics: (featureId: string, samplePointMm: [number, number, number], faceRole: string) =>
        viewportSectionGeometryDiagnostics(featureId, samplePointMm, faceRole),
      projectPoint: viewportProjectPoint,
      viewDir: () => viewportViewDir(),
      // Phase 4 acceptance: sketch → extrude through the real core path.
      // Single commit: create with the rect content directly (one Undo step,
      // current revision — no stale setFeatures).
      createRectSketch: async (w: number, h: number, planeKind = "XY") => {
        const { featureId, revision } = await coreClient.createSketch({
          planeKind: planeKind as "XY" | "XZ" | "YZ",
          model: defaultRectModel(w, h),
        });
        const full = await coreClient.requestSketch(featureId);
        useDocumentUiStore.getState().upsertSketch({
          featureId,
          planeKind: full.planeKind,
          plane: full.plane,
          supportRef: full.supportRef,
          points: full.points.length,
          lines: full.lines.length,
          circles: full.circles.length,
          constraints: full.constraints.length,
          model: full,
        });
        useDocumentUiStore.getState().setFeatures(
          useDocumentUiStore.getState().features,
          revision,
        );
        useSelectionStore.getState().select(featureId, false);
        const hook = (
          window as unknown as { __kreoda_test: { snapshot: () => unknown } }
        ).__kreoda_test;
        return hook.snapshot();
      },
      createProjectionSketch: async (model: SketchModel) => {
        const { featureId } = await coreClient.createSketch({ planeKind: "XY", model });
        const snapshot = await coreClient.requestSnapshot();
        await syncFromCoreList(snapshot.features, snapshot.revision, snapshot.sketches, null, snapshot.datums);
        const full = await coreClient.requestSketch(featureId);
        useDocumentUiStore.getState().upsertSketch({
          featureId, planeKind: full.planeKind, plane: full.plane, supportRef: full.supportRef,
          points: full.points.length, lines: full.lines.length, circles: full.circles.length,
          constraints: full.constraints.length, projectionGroups: full.projectionGroups,
          geometryCurrent: full.geometryCurrent, status: full.status, error: full.error,
          blockingSourceIds: full.blockingSourceIds, model: full,
        });
        useSelectionStore.getState().select(featureId, false);
        return (window as unknown as { __kreoda_test: { snapshot: () => unknown } }).__kreoda_test.snapshot();
      },
      surfaceLoftSewFixtureE2E: async () => {
        const datum = await coreClient.datumCommand(CommandType.CreateDatumPlane, {
          definition: { type: "offset", base: { type: "principal", planeKind: "XY" }, offsetMm: 20 },
        });
        const topPlane = datum.datums.find(item => item.kind === "DatumPlane" && item.definition.offsetMm === 20);
        if (!topPlane) throw new Error("surface fixture offset plane was not created");
        const square: SketchModel = {
          points: [
            { id: "a", x: 0, y: 0, fixed: true }, { id: "b", x: 10, y: 0, fixed: true },
            { id: "c", x: 10, y: 10, fixed: true }, { id: "d", x: 0, y: 10, fixed: true },
          ],
          lines: [
            { id: "ab", p1: "a", p2: "b" }, { id: "bc", p1: "b", p2: "c" },
            { id: "cd", p1: "c", p2: "d" }, { id: "da", p1: "d", p2: "a" },
          ],
          circles: [], arcs: [], constraints: [],
        };
        const capLine = (z: number): SketchModel => ({
          points: [{ id: "a", x: 0, y: z, fixed: true }, { id: "b", x: 10, y: z, fixed: true }],
          lines: [{ id: "edge", p1: "a", p2: "b" }],
          circles: [], arcs: [], constraints: [],
        });
        const loftBottom = await coreClient.createSketch({ planeKind: "XY", model: square });
        const loftTop = await coreClient.createSketch({ planeKind: "XY", supportRef: topPlane.featureId, model: square });
        const capBottom = await coreClient.createSketch({ planeKind: "YZ", model: capLine(0) });
        const capTop = await coreClient.createSketch({ planeKind: "YZ", model: capLine(20) });
        const snapshot = await coreClient.requestSnapshot();
        await syncFromCoreList(snapshot.features, snapshot.revision, snapshot.sketches, null, snapshot.datums);
        return { loftBottom: loftBottom.featureId, loftTop: loftTop.featureId, capBottom: capBottom.featureId, capTop: capTop.featureId };
      },
      editProjectionSourceCircle: async (featureId: string, radiusMm: number, entityId?: string) => {
        const full = await coreClient.requestSketch(featureId);
        const next: SketchModel = {
          points: full.points,
          lines: full.lines,
          circles: full.circles.map((circle, index) => index === 0
            ? { ...circle, r: radiusMm, ...(entityId ? { id: entityId } : {}) } : circle),
          arcs: full.arcs ?? [],
          constraints: full.constraints,
        };
        await coreClient.updateSketch({ featureId, model: next });
        const snapshot = await coreClient.requestSnapshot();
        await syncFromCoreList(snapshot.features, snapshot.revision, snapshot.sketches, null, snapshot.datums);
        const updated = await coreClient.requestSketch(featureId);
        const current = useDocumentUiStore.getState().sketches.find(item => item.featureId === featureId);
        if (current) useDocumentUiStore.getState().upsertSketch({
          ...current, planeKind: updated.planeKind, plane: updated.plane, supportRef: updated.supportRef,
          points: updated.points.length, lines: updated.lines.length, circles: updated.circles.length,
          constraints: updated.constraints.length, projectionGroups: updated.projectionGroups,
          geometryCurrent: updated.geometryCurrent, status: updated.status, error: updated.error,
          blockingSourceIds: updated.blockingSourceIds, model: updated,
        });
        return (window as unknown as { __kreoda_test: { snapshot: () => unknown } }).__kreoda_test.snapshot();
      },
      nativeProjection: (featureId: string, groupId?: string) => coreClient.requestSketchProjection(featureId, groupId),
      seedProjectionForOpenTest: async (featureId: string, groupId: string, definition: import("@kreoda/protocol").SketchProjectionDefinition) => {
        const state = useDocumentUiStore.getState();
        const result = await coreClient.setSketchProjection(featureId, groupId, definition);
        await syncSketchProjectionMutation(result, state.documentId, state.epoch);
        return (window as unknown as { __kreoda_test: { snapshot: () => unknown } }).__kreoda_test.snapshot();
      },
      openSketch: (featureId: string) => {
        setEditingSketch(featureId);
        const hook = (
          window as unknown as { __kreoda_test: { snapshot: () => unknown } }
        ).__kreoda_test;
        return hook.snapshot();
      },
      sketchModel: (featureId: string) => coreClient.requestSketch(featureId),
      extrudeSketch: async (sketchId: string, distanceMm: number) => {
        await executeCommand("CreateExtrude", { sketchId, distanceMm });
        const hook = (
          window as unknown as { __kreoda_test: { snapshot: () => unknown } }
        ).__kreoda_test;
        return hook.snapshot();
      },
      // Scenario A (§62): hole through a named face at face-local (x, y).
      // depthMode/depthMm optional (blind holes: T1 E2E coverage).
      makeHole: async (
        targetId: string,
        faceRole: string,
        xMm: number,
        yMm: number,
        diameterMm: number,
        depthMode: "throughAll" | "blind" = "throughAll",
        depthMm = 0,
      ) => {
        await executeCommand("CreateHole", {
          targetId,
          faceRole,
          xMm,
          yMm,
          diameterMm,
          depthMode,
          depthMm,
        });
        const hook = (
          window as unknown as { __kreoda_test: { snapshot: () => unknown } }
        ).__kreoda_test;
        return hook.snapshot();
      },
    };
  }, []);

  const openSketchEditor = (id: string): void => {
    // Select the sketch noun, then open the 2D editor (§21 + §26).
    useSelectionStore.getState().select(id, false);
    setEditingSketch(id);
  };

  const createSketch = async (): Promise<void> => {
    try {
      await executeCommand("CreateSketch", { planeKind: "XY" });
      const sk = useDocumentUiStore.getState().sketches;
      const last = sk[sk.length - 1];
      if (last) openSketchEditor(last.featureId);
    } catch {
      // Dialogs surface registry errors; silent here is fine.
    }
  };

  return (
    <div className="h-full">
      {view === "home" ? (
        <HomeScreen
          onEnterWorkspace={enterWorkspace}
          onOpenRecent={async path => {
            const error = await openDocumentAtPath(path);
            if (!error) enterWorkspace();
            return error;
          }}
          onOpenProject={() => {
            enterWorkspace();
            setProjectOpen(true);
          }}
          onImport={() => {
            void openDocument().then(error => {
              if (error) window.alert(error);
              else enterWorkspace();
            });
          }}
          onTemplate={() => setShowTemplates(true)}
          onDraw={() => {
            enterWorkspace();
            void createSketch();
          }}
          onMeasure={() => {
            enterWorkspace();
            setPropsOpen(true);
          }}
          onExport={() => {
            enterWorkspace();
            void saveDocument().then(error => {
              if (error) window.alert(error);
            });
          }}
          onSettings={() => setShowSettings(true)}
        />
      ) : (
      <>
      <button
        type="button"
        onClick={() => {
          setSurfaceOpen(false);
          setView("home");
        }}
        data-testid="back-home"
        aria-label="Torna alla home"
        title="Torna alla home"
        className="kreoda-float absolute left-3 top-3 z-50 rounded-xl px-2.5 py-1.5 text-xs text-white/70 hover:bg-white/10 hover:text-white"
      >
        ⌂ Home
      </button>
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center text-sm text-white/50">
            Loading workspace…
          </div>
        }
      >
      <WorkspaceChrome
        onAdd={setAdding}
        onSketch={() => void createSketch()}
        onHole={() => setHoling(true)}
        onDressUp={(kind) => setDressUp(kind)}
        onShell={() => {
          setSurfaceOpen(false);
          setShelling(true);
        }}
        onExtrude={() => setExtruding(true)}
        onPlugins={() => setShowPlugins(true)}
        onReference={() => setShowReference(true)}
        onReferenceGeometry={() => {
          setSurfaceOpen(false);
          setShowReferenceGeometry(true);
        }}
        onInstance={() => {
          setSurfaceOpen(false);
          setShowInstance(true);
        }}
        onMirror={() => {
          setSurfaceOpen(false);
          setShowMirror(true);
        }}
        onBodyPattern={() => {
          setSurfaceOpen(false);
          setShowBodyPattern(true);
        }}
        onCircularPattern={() => {
          setSurfaceOpen(false);
          setShowCircularPattern(true);
        }}
        onEditSketch={openSketchEditor}
        projectOpen={projectOpen}
        onProjectOpenChange={setProjectOpen}
        propsOpen={propsOpen}
        onPropsOpenChange={setPropsOpen}
        surfaceOpen={surfaceOpen}
        onSurfaceOpenChange={(open) => {
          if (open) {
            setShowReferenceGeometry(false);
            setShowInstance(false);
          }
          setSurfaceOpen(open);
        }}
        showRecovery={showRecovery}
        onRestoreRecovery={() =>
          restoreRecovery()
            .then(() => setShowRecovery(false))
            .catch(() => {})
        }
        onDiscardRecovery={() =>
          discardRecovery()
            .then(() => setShowRecovery(false))
            .catch(() => setShowRecovery(false))
        }
        crashed={crashed}
        bundlePath={bundlePath}
        bundleFullModel={bundleFullModel}
        onBundleFullModelChange={setBundleFullModel}
        onSaveCrashBundle={() => void saveCrashBundle()}
        updateVersion={updateVersion}
        showOnboarding={showOnboarding}
        onOnboardingSketch={() => {
          setShowOnboarding(false);
          void createSketch();
        }}
        onOnboardingDone={() => setShowOnboarding(false)}
        hasModel={hasModel}
        hasFeatures={features.length > 0}
        sketchOpen={editingSketch !== null}
      />
      </Suspense>
      <AddPrimitiveDialog kind={adding} onClose={() => setAdding(null)} />
      {editingSketch && (
        <SketchEditor
          sketchId={editingSketch}
          onClose={() => setEditingSketch(null)}
        />
      )}
      {showPlugins && <PluginsDialog onClose={() => setShowPlugins(false)} />}
      {showReference && (
        <ReferenceDialog onClose={() => setShowReference(false)} />
      )}
      {showReferenceGeometry && (
        <ReferenceGeometryPanel
          onClose={() => setShowReferenceGeometry(false)}
          onSketchCreated={openSketchEditor}
        />
      )}
      {showInstance && (
        <InstanceDialog onClose={() => setShowInstance(false)} />
      )}
      {showMirror && <MirrorDialog onClose={() => setShowMirror(false)} />}
      {showBodyPattern && (
        <BodyPatternDialog onClose={() => setShowBodyPattern(false)} />
      )}
      {showCircularPattern && (
        <CircularPatternDialog onClose={() => setShowCircularPattern(false)} />
      )}
      {extruding && <ExtrudeDialog onClose={() => setExtruding(false)} />}
      {holing && <HoleDialog onClose={() => setHoling(false)} />}
      {dressUp && (
        <DressUpDialog kind={dressUp} onClose={() => setDressUp(null)} />
      )}
      {shelling && <ShellDialog onClose={() => setShelling(false)} />}
      </>
      )}
      {showTemplates && (
        <TemplateDialog
          onClose={() => setShowTemplates(false)}
          onDone={() => {
            setShowTemplates(false);
            enterWorkspace();
          }}
        />
      )}
      {showSettings && <SettingsDialog onClose={() => setShowSettings(false)} />}
    </div>
  );
}
