import { useEffect, useMemo, useRef, useState } from "react";
import { useSharedTargetStore, visibleSharedTargets } from "../model/shared-targets";
import { CadViewport } from "../viewport/CadViewport";
import { surfaceFeatureIds, useDocumentUiStore, useSelectionStore, useToolStore } from "../stores";
import { clampDimension, resolvePullTarget } from "../interaction/pull";
import { coreClient } from "../ipc/coreClient";
import { executeCommand } from "../commands/execute";
import { setViewportHandle, viewportIsSurfacePickPending } from "../viewport/viewportHandle";
import { markPullLearned } from "./Onboarding";
import { useReferenceStore } from "../reference/store";
import { t } from "../i18n";
import { useSectionStore } from "../section/store";
import { refreshSketchProjection } from "../model/sync";
import { useZebraStore } from "../analysis/zebra";

interface PullSession {
  pointerId: number;
  featureId: string;
  faceId: string;
  paramName: string;
  startValueMm: number;
  axisX: number;
  axisY: number;
  startClientX: number;
  startClientY: number;
  mmPerPx: number;
  lastSentValue: number;
  lastSentAt: number;
  moved: boolean;
}

/** Imperative viewport host — keeps pointer events out of React (§15). */
export function Viewport() {
  const ref = useRef<HTMLDivElement>(null);
  const vpRef = useRef<CadViewport | null>(null);
  const sessionRef = useRef<PullSession | null>(null);
  const hover = useSelectionStore((s) => s.hover);
  const select = useSelectionStore((s) => s.select);
  const selectedIds = useSelectionStore((s) => s.selectedIds);
  const mode = useSelectionStore((s) => s.mode);
  const activeTool = useToolStore((s) => s.activeTool);
  const zebraEnabled = useZebraStore(s => s.enabled);
  const zebraBands = useZebraStore(s => s.bands);
  const zebraAngle = useZebraStore(s => s.angleDeg);
  const curvature = useZebraStore(s => s.curvature);
  const meshes = useDocumentUiStore((s) => s.meshes);
  const bodies = useDocumentUiStore((s) => s.bodies);
  const features = useDocumentUiStore((s) => s.features);
  const datums = useDocumentUiStore(s => s.datums);
  const sketches = useDocumentUiStore(s => s.sketches);
  const projectionViews = useDocumentUiStore(s => s.projectionViews);
  const connectionGeneration = useDocumentUiStore(s => s.connectionGeneration);
  const meshRevision = useDocumentUiStore((s) => s.meshRevision);
  const openedMeshFrame = useDocumentUiStore((s) => s.openedMeshFrame);
  const lastFramedOpen = useRef<typeof openedMeshFrame>(null);
  const targetEvents = useSharedTargetStore(s => s.events);
  const targetContext = useSharedTargetStore(s => s.context);
  const documentId = useDocumentUiStore(s => s.documentId);
  const revision = useDocumentUiStore(s => s.revision);
  const sectionEnabled = useSectionStore((s) => s.enabled);
  const sectionPlane = useSectionStore((s) => s.plane);
  const sharedIds = useMemo(() => visibleSharedTargets(meshes, { documentId, revision }, datums).flatMap(target => target.ids),
    [meshes, meshRevision, datums, targetEvents, targetContext, documentId, revision]);
  const refPlanes = useReferenceStore((s) => s.planes);
  const [pullHint, setPullHint] = useState<string | null>(null);

  useEffect(() => {
    if (!ref.current) return;
    const vp = new CadViewport(ref.current, {
      onHover: (id) => {
        if (sessionRef.current) return;
        // Distinct-only: the viewport coalesces picks to one per frame but
        // still re-fires over the same face — skip the store round-trip so
        // React never re-renders at pointer frequency for a no-op.
        if (useSelectionStore.getState().hoveredId === id) return;
        hover(id);
        vp.setHover(id);
      },
      onSelect: (id, additive) => {
        if (sessionRef.current) return;
        select(id, additive);
      },
    });
    vpRef.current = vp;
    lastFramedOpen.current = null;
    setViewportHandle({
      faceScreenPoint: (featureId, role) =>
        vpRef.current?.faceScreenPoint(featureId, role) ?? null,
      sectionGeometryDiagnostics: (featureId, samplePointMm, faceRole) =>
        vpRef.current?.sectionGeometryDiagnostics(featureId, samplePointMm, faceRole) ?? null,
      setView: (name) => vpRef.current?.setView(name),
      projectPoint: (p) => vpRef.current?.projectPoint(p) ?? null,
      viewDir: () => vpRef.current?.viewDir() ?? null,
      beginReferenceMeasure: (id) =>
        vpRef.current?.beginReferenceMeasure(id) ?? Promise.resolve(null),
      cancelReferenceMeasure: () => vpRef.current?.cancelReferenceMeasure(),
      beginSurfacePointPick: (targetId) => vpRef.current?.beginSurfacePointPick(targetId) ?? Promise.resolve(null),
      beginSurfaceEdgePick: (targetId) => vpRef.current?.beginSurfaceEdgePick(targetId) ?? Promise.resolve(null),
      cancelSurfacePick: () => vpRef.current?.cancelSurfacePick(),
      isSurfacePickPending: () => vpRef.current?.isSurfacePickPending() ?? false,
      setSurfacePointMarker: (pointMm) => vpRef.current?.setSurfacePointMarker(pointMm),
      setSurfaceEdgeHighlight: (edgeId) => vpRef.current?.setSurfaceEdgeHighlight(edgeId),
      renderStats: () => vpRef.current?.renderStats() ?? null,
      meshIdentity: (featureId) => vpRef.current?.meshIdentity(featureId) ?? null,
      sketchProjectionSummary: (featureId) => vpRef.current?.sketchProjectionSummary(featureId) ?? null,
      sharedTargetSummary: () => vpRef.current?.sharedTargetSummary() ?? null,
    });
    return () => {
      try {
        vpRef.current?.cancelSurfacePick();
        vpRef.current?.cancelReferenceMeasure();
      } catch {
        // Best-effort: unmount must never throw.
      }
      setViewportHandle(null);
      vp.dispose();
      vpRef.current = null;
    };
  }, [hover, select]);

  useEffect(() => {
    if (sectionEnabled && Object.keys(meshes).length === 0 && bodies.length === 0 &&
        !features.some((feature) => feature.type === "Instance")) {
      useSectionStore.getState().reset();
      vpRef.current?.setSection(null);
      return;
    }
    vpRef.current?.setSection(sectionEnabled ? sectionPlane : null);
  }, [sectionEnabled, sectionPlane, meshes, meshRevision, bodies, features]);

  useEffect(() => {
    vpRef.current?.setZebra({ enabled: zebraEnabled, bands: zebraBands, angleDeg: zebraAngle });
  }, [zebraEnabled, zebraBands, zebraAngle]);
  useEffect(() => { vpRef.current?.setCurvature(curvature); }, [curvature]);

  // Canonical → scene sync (§66): only on committed mesh updates, never on
  // pointer frequency. Slice 4: the meshes map holds VISIBLE tips only
  // (one entry per physical object) — syncMeshes reconciles the rest away.
  useEffect(() => {
    vpRef.current?.syncMeshes(meshes, surfaceFeatureIds(features));
  }, [meshes, meshRevision, features]);

  useEffect(() => {
    const vp = vpRef.current;
    if (!vp || !openedMeshFrame || lastFramedOpen.current === openedMeshFrame) return;
    const view = useDocumentUiStore.getState();
    if (view.openedMeshFrame === openedMeshFrame && view.epoch === openedMeshFrame.epoch &&
        view.revision === openedMeshFrame.revision && view.meshes === meshes &&
        Object.keys(meshes).length > 0) {
      vp.frameAll();
      lastFramedOpen.current = openedMeshFrame;
    }
  }, [openedMeshFrame, meshes]);

  // Reference planes (§29 Stage A): view aids, reconciled like meshes.
  useEffect(() => {
    vpRef.current?.syncReferencePlanes(refPlanes);
  }, [refPlanes]);
  useEffect(() => { vpRef.current?.syncDatums(datums); },[datums]);
  useEffect(() => { vpRef.current?.syncSketchProjections?.(projectionViews); }, [projectionViews]);

  useEffect(() => {
    for (const sketch of sketches) {
      if (sketch.projectionGroups?.length) void refreshSketchProjection(sketch.featureId).catch(() => {});
    }
  }, [sketches, documentId, revision, connectionGeneration]);

  useEffect(() => {
    vpRef.current?.setSelected(selectedIds);
  }, [selectedIds]);

  useEffect(() => { vpRef.current?.setSharedTargets(sharedIds); }, [sharedIds]);

  useEffect(() => {
    // auto = contextual face picking (§16); body/edge/face force the filter.
    vpRef.current?.setPickMode(
      mode === "body" || mode === "edge" || mode === "face" ? mode : "auto",
    );
  }, [mode]);

  // Direct manipulation loop (§17): drag face → source parameter.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const endSession = (cancelled: boolean): void => {
      const vp = vpRef.current;
      const s = sessionRef.current;
      sessionRef.current = null;
      if (cancelled && s) void coreClient.cancelPreview(s.featureId).catch((error: unknown) =>
        setPullHint(error instanceof Error ? error.message : t("sketch.errCommitFailed")));
      if (vp) {
        if (cancelled) vp.cancelCameraGesture();
        vp.setCameraInputEnabled(true);
        vp.showPreviewMesh(null);
      }
      if (cancelled) setPullHint(null);
    };

    const onPointerDown = (e: PointerEvent): void => {
      const vp = vpRef.current;
      if (!vp || viewportIsSurfacePickPending() || activeTool !== "pull" || e.button !== 0) return;
      const hit = vp.pickFaceAt(e.clientX, e.clientY);
      if (!hit) {
        setPullHint(t("viewport.pullFree"));
        return;
      }
      const feature = useDocumentUiStore
        .getState()
        .features.find((f) => f.featureId === hit.featureId);
      if (!feature) return;
      const resolved = resolvePullTarget(feature, hit.faceId);
      if (!resolved.ok) {
        setPullHint(t("viewport.pullReason", { reason: resolved.reason }));
        return;
      }
      // Screen-space drag axis: project grab point and point+normal.
      const a = vp.worldToClient(hit.point);
      const tip = vp.worldToClient(
        hit.point.clone().add(hit.normal),
      );
      const dx = tip.x - a.x;
      const dy = tip.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) return;
      sessionRef.current = {
        pointerId: e.pointerId,
        featureId: hit.featureId,
        faceId: hit.faceId,
        paramName: resolved.target.paramName,
        startValueMm: resolved.target.startValueMm,
        axisX: dx / len,
        axisY: dy / len,
        startClientX: e.clientX,
        startClientY: e.clientY,
        mmPerPx: vp.mmPerPixel(),
        lastSentValue: resolved.target.startValueMm,
        lastSentAt: 0,
        moved: false,
      };
      vp.setCameraInputEnabled(false);
      setPullHint(
        t("viewport.dragging", { p: resolved.target.paramName, v: resolved.target.startValueMm.toFixed(1) }),
      );
    };

    const onPointerMove = (e: PointerEvent): void => {
      const vp = vpRef.current;
      const s = sessionRef.current;
      if (!vp || !s || e.pointerId !== s.pointerId) return;
      const dxPx = e.clientX - s.startClientX;
      const dyPx = e.clientY - s.startClientY;
      if (Math.hypot(dxPx, dyPx) > 3) s.moved = true;
      if (!s.moved) return;
      const alongPx = dxPx * s.axisX + dyPx * s.axisY;
      const value = clampDimension(s.startValueMm + alongPx * s.mmPerPx);
      // Throttled transient preview (§13): no commit, no revision. The hint
      // updates at preview cadence too — setState per pointermove re-rendered
      // this component (and its subtree) even when the preview was dropped.
      const now = performance.now();
      if (Math.abs(value - s.lastSentValue) < 0.5 || now - s.lastSentAt < 40) {
        return;
      }
      s.lastSentValue = value;
      s.lastSentAt = now;
      setPullHint(
        t("viewport.dragging", { p: s.paramName, v: value.toFixed(1) }),
      );
      void coreClient
        .setFeatureParameter(s.featureId, s.paramName, value, true)
        .then(
          (mesh) => {
            if (sessionRef.current !== s) return;
            if ("positions" in mesh) vp.showPreviewMesh(mesh);
          },
          (err: unknown) => {
            // M13: throttled previews swallow transient PREVIEW_FAILED (e.g.
            // hole target vanished) — debug-log so the commit path still
            // surfaces it honestly via executeCommand.
            console.debug("[preview] failed:", err instanceof Error ? err.message : err);
          },
        );
    };

    const onPointerUp = (e: PointerEvent): void => {
      const s = sessionRef.current;
      if (!s || e.pointerId !== s.pointerId) return;
      const wasDrag = s.moved;
      const dxPx = e.clientX - s.startClientX;
      const dyPx = e.clientY - s.startClientY;
      const alongPx = dxPx * s.axisX + dyPx * s.axisY;
      const value = clampDimension(s.startValueMm + alongPx * s.mmPerPx);
      endSession(false);
      if (!wasDrag) {
        // Treated as a plain face select (pull mode stays non-destructive).
        select(s.faceId, false);
        return;
      }
      setPullHint(t("viewport.committing", { p: s.paramName, v: value.toFixed(1) }));
      void executeCommand("SetDimension", {
        featureId: s.featureId,
        paramName: s.paramName,
        valueMm: value,
      }).then(
        () => {
          markPullLearned();
          setPullHint(null);
        },
        (err: unknown) =>
          setPullHint(err instanceof Error ? err.message : t("sketch.errCommitFailed")),
      );
    };

    const onPointerCancel = (e: PointerEvent): void => {
      if (sessionRef.current?.pointerId === e.pointerId) endSession(true);
    };

    const onLostPointerCapture = (e: PointerEvent): void => {
      if (sessionRef.current?.pointerId === e.pointerId) endSession(true);
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape" && sessionRef.current) {
        endSession(true);
      }
    };

    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointercancel", onPointerCancel);
    el.addEventListener("lostpointercapture", onLostPointerCapture);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      endSession(true);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("pointercancel", onPointerCancel);
      el.removeEventListener("lostpointercapture", onLostPointerCapture);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [activeTool, select]);

  return (
    <div ref={ref} className="h-full w-full" data-testid="viewport">
      {pullHint && (
        <div className="pointer-events-none absolute bottom-28 left-1/2 -translate-x-1/2 rounded-md bg-black/70 px-3 py-1.5 text-xs text-amber-100">
          {pullHint}
        </div>
      )}
    </div>
  );
}
