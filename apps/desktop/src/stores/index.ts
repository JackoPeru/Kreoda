// Zustand stores by concern (§35). Never one giant store.
// Renderer owns UI/camera/selection state + read-only summaries (§9).

import { create } from "zustand";
import type { CoreMeshData, SketchModel, DatumDescriptor, SketchPlaneFrame, SketchProjectionResult } from "@kreoda/protocol";
import { featureGeometryKind, type SelectionKind as CanonicalSelectionKind } from "@kreoda/command-schema";
import type { FeatureSummary, SketchSummary } from "../ipc/coreClient";
import { t, featureTypeName } from "../i18n";
import { useSectionStore } from "../section/store";
import { useZebraStore } from "../analysis/zebra";

export interface SketchEntry extends SketchSummary {
  model?: SketchModel & { planeKind?: string; plane?: SketchPlaneFrame; supportRef?: string };
}

export interface SketchProjectionView {
  documentId: string;
  sessionId: string;
  revision: number;
  epoch: number;
  connectionGeneration: number;
  projection: SketchProjectionResult;
}

export interface ModelTreeItem {
  id: string;
  name: string;
  kind: "body" | "surface" | "feature" | "sketch" | "datum";
  children?: ModelTreeItem[];
}

/**
 * Slice 4: Body/Feature projection (renderer mirror of core BodyStore,
 * native/kreoda-core/src/model/body.h — same rule, no core wire change:
 * no IPC response carries a bodies section, only manifest.json inside the
 * .icad file does; BodiesMatchRecords enforces tip == history.back() in
 * every valid state, so this deterministic derivation EQUALS the
 * authoritative model. One Box→Hole→Fillet = 1 body, tip = visible result.
 */
export interface BodyInfo {
  bodyId: string;
  history: string[];
  tipFeatureId: string;
  geometryKind?: "solid" | "surface";
  visible?: boolean;
}

function featureGeometryKindFor(featureId: string, known: Map<string, FeatureSummary>): "solid" | "surface" {
  const feature = known.get(featureId);
  if (!feature) return "solid";
  if (featureGeometryKind(feature.type) === "surface") return "surface";
  if (feature.type !== "Instance" || feature.dependsOn.length !== 1) return "solid";
  const source = known.get(feature.dependsOn[0]!);
  return source && featureGeometryKind(source.type) === "surface" ? "surface" : "solid";
}

/** Effective surface identities for this summary, including supported direct Instances. */
export function surfaceFeatureIds(features: FeatureSummary[]): Set<string> {
  const known = new Map(features.map(feature => [feature.featureId, feature]));
  return new Set(features.filter(feature =>
    featureGeometryKindFor(feature.featureId, known) === "surface",
  ).map(feature => feature.featureId));
}

/** Central feature→body semantics table (mirrors FeatureBodySemantics). */
export function featureBodySemantics(
  type: string,
): "new" | "advances" | "none" {
  if (
    type === "Hole" ||
    type === "HolePattern" || // Slice 5: one cumulative record, same advance
    type === "Fillet" ||
    type === "Chamfer" ||
    type === "Union" ||
    type === "Subtract" ||
    type === "Intersect"
  ) {
    return "advances";
  }
  if (type === "Sketch" || type === "Instance" || type === "DatumPlane" || type === "DatumAxis" || type === "DatumPoint") return "none";
  return "new";
}

export function bodyIdForRoot(rootFeatureId: string): string {
  return `body-${rootFeatureId}`;
}

/** Stable grouping with predecessors first (mirrors rebuildFromRecords). */
export function buildBodies(features: FeatureSummary[]): BodyInfo[] {
  const bodies: BodyInfo[] = [];
  const memberOf = (id: string): BodyInfo | undefined =>
    bodies.find((b) => b.history.includes(id));
  const attach = (f: FeatureSummary): void => {
    const sem = featureBodySemantics(f.type);
    if (sem === "none" || memberOf(f.featureId)) return;
    if (sem === "new") {
      bodies.push({
        bodyId: bodyIdForRoot(f.featureId),
        history: [f.featureId],
        tipFeatureId: f.featureId,
        geometryKind: featureGeometryKind(f.type),
      });
      return;
    }
    // AdvancesBody: join the deps[0] target's body; missing target roots a
    // fresh body so every solid feature belongs to exactly one body.
    const target = f.dependsOn[0];
    const owner = target !== undefined ? memberOf(target) : undefined;
    if (owner) {
      owner.history.push(f.featureId);
      owner.tipFeatureId = f.featureId;
      owner.geometryKind = featureGeometryKind(f.type);
    } else {
      bodies.push({
        bodyId: bodyIdForRoot(f.featureId),
        history: [f.featureId],
        tipFeatureId: f.featureId,
        geometryKind: featureGeometryKind(f.type),
      });
    }
  };
  const known = new Map(features.map((f) => [f.featureId, featureBodySemantics(f.type)]));
  const adopted = new Set<string>();
  for (let pass = 0; pass < features.length; pass++) {
    let progress = false;
    for (const f of features) {
      if (adopted.has(f.featureId)) continue;
      const target = f.dependsOn[0];
      if (featureBodySemantics(f.type) === "advances" && target !== undefined &&
          known.has(target) && known.get(target) !== "none" && !memberOf(target)) continue;
      attach(f);
      adopted.add(f.featureId);
      progress = true;
    }
    if (!progress) break;
  }
  for (const f of features) if (!adopted.has(f.featureId)) attach(f);
  for (const body of bodies) {
    const tip = features.find(f => f.featureId === body.tipFeatureId);
    const nativeBody = features.find(f => f.bodyId === body.bodyId && f.bodyTip === true);
    body.visible = (nativeBody ?? tip)?.bodyVisible !== false;
  }
  return bodies;
}

/**
 * Renderable feature ids: body tips plus NonBody solids with their own mesh
 * (Instance assembly occurrences, Phase 9d). Sketches render as overlays,
 * never B-Rep meshes. Historical (non-tip) features keep their summaries
 * for history/recompute but never enter the scene map.
 */
export function visibleFeatureIds(features: FeatureSummary[]): string[] {
  const ids = buildBodies(features).filter(b => b.visible !== false).map((b) => b.tipFeatureId);
  for (const f of features) {
    if (f.type === "Instance") ids.push(f.featureId);
  }
  return ids;
}

interface DocumentUiState {
  documentId: string;
  revision: number;
  /** Bumped on every document reset; stale async sets carry the old one. */
  epoch: number;
  connectionGeneration: number;
  coreRunning: boolean;
  coreVersion: string | null;
  /** Read-only projection of canonical features (§9). */
  features: FeatureSummary[];
  /**
   * Slice 4: Body projection derived from features (see buildBodies).
   * Authoritative grouping — the tree and the tip-only scene map read this,
   * never a renderer-side regrouping.
   */
  bodies: BodyInfo[];
  /** Sketches (2D, rendered as overlay — never B-Rep meshes). */
  sketches: SketchEntry[];
  projectionViews: Record<string, SketchProjectionView>;
  datums: DatumDescriptor[];
  /** Render buffers keyed by feature UUID — replaced wholesale per update. */
  meshes: Record<string, CoreMeshData>;
  meshRevision: number;
  /** Document view to fit when its opened meshes are shown. */
  openedMeshFrame: { epoch: number; revision: number } | null;
  undos: number;
  redos: number;
  setUndoDepth: (undos: number, redos: number) => void;
  setCoreStatus: (running: boolean, version?: string | null) => void;
  advanceConnectionGeneration: () => void;
  setProjectionView: (view: SketchProjectionView) => void;
  clearSketchProjection: (featureId: string) => void;
  clearProjectionViews: () => void;
  setFeatures: (
    features: FeatureSummary[],
    revision: number,
    epoch?: number,
  ) => void;
  setSketches: (sketches: SketchEntry[], revision?: number, epoch?: number) => void;
  setDatums: (datums: DatumDescriptor[], revision?: number, epoch?: number) => void;
  upsertSketch: (sketch: SketchEntry) => void;
  upsertMesh: (
    featureId: string,
    mesh: CoreMeshData,
    revision: number,
    epoch?: number,
  ) => void;
  replaceAllMeshes: (
    meshes: Record<string, CoreMeshData>,
    revision: number,
    epoch?: number,
  ) => void;
  resetDocument: (documentId: string) => void;
}

function featureLabel(f: FeatureSummary): string {
  const type = featureTypeName(f.type);
  if (f.paramsMm.length > 0) return `${type} ${f.paramsMm.join("×")}`;
  if (f.dependsOn.length > 0) {
    return f.dependsOn.length > 1
      ? t("tree.depMany", { type, n: f.dependsOn.length })
      : t("tree.depOne", { type });
  }
  return type;
}

function toTreeItems(
  features: FeatureSummary[],
  sketches: SketchEntry[],
  bodies: BodyInfo[],
  datums: DatumDescriptor[] = [],
): ModelTreeItem[] {
  const skItems = sketches.map((s) => ({
    id: s.featureId,
    name: t("tree.sketch", { plane: s.planeKind, p: s.points, c: s.constraints }),
    kind: "sketch" as const,
  }));
  const byId = new Map(features.map((f) => [f.featureId, f]));
  const covered = new Set<string>();
  const bodyItems: ModelTreeItem[] = bodies.map((b, i) => {
    for (const id of b.history) covered.add(id);
    // Single-root body: flat row exactly as before (no nesting noise).
    if (b.history.length === 1) {
      const f = byId.get(b.history[0]!);
      return {
        id: b.history[0]!,
        name: f ? featureLabel(f) : b.history[0]!,
        kind: b.geometryKind === "surface" ? "surface" as const : "body" as const,
      };
    }
    return {
      id: b.bodyId,
      name: t("tree.body", { n: i + 1 }),
      kind: b.geometryKind === "surface" ? "surface" as const : "body" as const,
      children: b.history.map((id) => ({
        id,
        name: byId.get(id) ? featureLabel(byId.get(id)!) : id,
        kind: "feature" as const,
      })),
    };
  });
  // NonBody solids outside any body (Instance occurrences) keep flat rows.
  const extraItems = features
    .filter((f) => !covered.has(f.featureId))
    .map((f) => ({ id: f.featureId, name: featureLabel(f),
      kind: featureGeometryKindFor(f.featureId, byId) === "surface" ? "surface" as const : "body" as const }));
  return [...datums.map(datum => ({ id: datum.featureId, name: `${featureTypeName(datum.kind)} · ${datum.featureId}`, kind: "datum" as const })), ...skItems, ...bodyItems, ...extraItems];
}

export const useDocumentUiStore = create<DocumentUiState>((set) => ({
  documentId: "doc-phase1",
  revision: 0,
  epoch: 0,
  connectionGeneration: 0,
  coreRunning: false,
  coreVersion: null,
  features: [],
  bodies: [],
  sketches: [],
  projectionViews: {},
  datums: [],
  meshes: {},
  meshRevision: 0,
  openedMeshFrame: null,
  undos: 0,
  redos: 0,
  setUndoDepth: (undos, redos) => set({ undos, redos }),
  setCoreStatus: (running, version = null) => set((s) => running === s.coreRunning
    ? { coreVersion: version ?? null }
    : { coreRunning: running, coreVersion: version ?? null,
        connectionGeneration: s.connectionGeneration + 1, projectionViews: {} }),
  advanceConnectionGeneration: () => set((s) => ({
    connectionGeneration: s.connectionGeneration + 1, projectionViews: {},
  })),
  setProjectionView: (view) => set((s) => {
    if (view.documentId !== s.documentId || view.revision !== s.revision ||
        view.epoch !== s.epoch || view.connectionGeneration !== s.connectionGeneration ||
        view.projection.featureId === "") return s;
    return { projectionViews: { ...s.projectionViews, [view.projection.featureId]: view } };
  }),
  clearSketchProjection: (featureId) => set((s) => {
    if (!(featureId in s.projectionViews)) return s;
    const projectionViews = { ...s.projectionViews };
    delete projectionViews[featureId];
    return { projectionViews };
  }),
  clearProjectionViews: () => set({ projectionViews: {} }),
  // Staleness guards (C5): async hydrations race (open/autosave/undo).
  // A set carrying an older revision — or an epoch from before a document
  // reset — is dropped instead of overwriting newer state.
  setFeatures: (features, revision, epoch) =>
    set((s) => {
      if (epoch !== undefined && epoch !== s.epoch) return s;
      if (revision < s.revision) return s;
      const bodies = buildBodies(features);
      // Tip swap without ghosts (Slice 4): a superseded tip's mesh leaves
      // the scene map the moment the model moves on (undo/redo tip steps
      // update the rendered object the same way). History summaries stay —
      // only render buffers are pruned.
      const visible = new Set<string>(bodies.filter(b => b.visible !== false).map((b) => b.tipFeatureId));
      for (const f of features) {
        if (f.type === "Instance") visible.add(f.featureId);
      }
      for (const f of features) {
        if (f.geometryCurrent === false || f.status === "unavailable") visible.delete(f.featureId);
      }
      let meshes = s.meshes;
      if (Object.keys(meshes).some((id) => !visible.has(id))) {
        meshes = Object.fromEntries(
          Object.entries(meshes).filter(([id]) => visible.has(id)),
        );
      }
      return {
        features,
        revision,
        bodies,
        ...(revision !== s.revision ? { projectionViews: {} } : {}),
        ...(meshes !== s.meshes
          ? { meshes, meshRevision: s.meshRevision + 1 }
          : {}),
      };
    }),
  setSketches: (sketches, revision, epoch) =>
    set((s) => {
      if (epoch !== undefined && epoch !== s.epoch) return s;
      if (revision !== undefined && revision < s.revision) return s;
      return revision !== undefined && revision !== s.revision
        ? { sketches, projectionViews: {} }
        : { sketches };
    }),
  setDatums: (datums, revision, epoch) => set(s => {
    if(epoch !== undefined && epoch !== s.epoch || revision !== undefined && revision < s.revision)return s;
    const incoming = new Set(datums.map(datum => datum.featureId));
    clearRemovedDatumSelections(new Set(s.datums.filter(datum => !incoming.has(datum.featureId)).map(datum => datum.featureId)));
    return { datums };
  }),
  upsertSketch: (sketch) =>
    set((s) => ({
      sketches: [
        ...s.sketches.filter((x) => x.featureId !== sketch.featureId),
        sketch,
      ],
    })),
  upsertMesh: (featureId, mesh, revision, epoch) =>
    set((s) => {
      if (epoch !== undefined && epoch !== s.epoch) return s;
      // The mesh carries its own core revision: an older mesh must never
      // overwrite a newer document (C5).
      if (mesh.revision < s.revision || revision < s.revision) return s;
      return {
        meshes: { ...s.meshes, [featureId]: mesh },
        meshRevision: s.meshRevision + 1,
        revision,
      };
    }),
  replaceAllMeshes: (meshes, revision, epoch) =>
    set((s) => {
      if (epoch !== undefined && epoch !== s.epoch) return s;
      if (revision < s.revision) return s;
      // Summaries are owned by setFeatures (authoritative list, always
      // committed first) — meshes only fill render buffers, so a partial
      // hydration never drops bodies from the tree (C4).
      return {
        meshes,
        meshRevision: s.meshRevision + 1,
        revision,
      };
    }),
  resetDocument: (documentId) => {
    // Document replacement must clear local presentation even while Home
    // has unmounted the viewport. Ordinary in-document updates never use this.
    useSectionStore.getState().reset();
    useZebraStore.getState().reset();
    clearRemovedDatumSelections(new Set(useDocumentUiStore.getState().datums.map(datum => datum.featureId)));
    set((s) => ({
      documentId,
      revision: 0,
      epoch: s.epoch + 1,
      features: [],
      bodies: [],
      sketches: [],
      projectionViews: {},
      datums: [],
      meshes: {},
      meshRevision: 0,
      openedMeshFrame: null,
    }));
  },
}));

export function buildTreeItems(
  features: FeatureSummary[],
  sketches: SketchEntry[] = [],
  bodies: BodyInfo[] = buildBodies(features),
  datums: DatumDescriptor[] = [],
): ModelTreeItem[] {
  return toTreeItems(features, sketches, bodies, datums);
}

export type SelectionMode =
  | "auto"
  | "body"
  | "face"
  | "edge"
  | "vertex"
  | "sketch";

interface SelectionState {
  mode: SelectionMode;
  selectedIds: string[];
  hoveredId: string | null;
  select: (id: string, additive: boolean) => void;
  hover: (id: string | null) => void;
  clear: () => void;
  setMode: (mode: SelectionMode) => void;
}

export type SelectionKind = CanonicalSelectionKind;

/** Id convention (§0.2): registered datum UUIDs keep their native kind; other
 *  bare UUIDs are body or sketch (store lookup decides); "uuid:role" = face;
 *  "uuid:edge…" = edge. */
export function selectionKindOf(id: string): SelectionKind {
  const datum = useDocumentUiStore.getState().datums.find((item) => item.featureId === id);
  if (datum?.kind === "DatumPlane") return "datumPlane";
  if (datum?.kind === "DatumAxis") return "datumAxis";
  if (datum?.kind === "DatumPoint") return "datumPoint";
  const cut = id.indexOf(":");
  if (cut < 0) return "body";
  return id.slice(cut + 1).startsWith("edge.") ? "edge" : "face";
}

/** Resolve a bare UUID against the sketch store (sketches select as nouns). */
export function isSketchId(id: string): boolean {
  const cut = id.indexOf(":");
  const bare = cut < 0 ? id : id.slice(0, cut);
  return useDocumentUiStore.getState().sketches.some((s) => s.featureId === bare);
}

export const useSelectionStore = create<SelectionState>((set) => ({
  mode: "auto",
  selectedIds: [],
  hoveredId: null,
  select: (id, additive) =>
    set((s) => ({
      selectedIds: additive
        ? s.selectedIds.includes(id)
          ? s.selectedIds.filter((x) => x !== id)
          : [...s.selectedIds, id]
        : [id],
    })),
  hover: (hoveredId) => set({ hoveredId }),
  clear: () => set({ selectedIds: [], hoveredId: null }),
  setMode: (mode) => set({ mode }),
}));

function clearRemovedDatumSelections(removed: ReadonlySet<string>): void {
  if (removed.size === 0) return;
  const state = useSelectionStore.getState();
  const selectedIds = state.selectedIds.filter(id => !removed.has(id));
  const hoveredId = state.hoveredId !== null && removed.has(state.hoveredId) ? null : state.hoveredId;
  if (selectedIds.length !== state.selectedIds.length || hoveredId !== state.hoveredId)
    useSelectionStore.setState({ selectedIds, hoveredId });
}

interface ToolState {
  activeTool: string;
  setTool: (t: string) => void;
}

export const useToolStore = create<ToolState>((set) => ({
  activeTool: "select",
  setTool: (activeTool) => set({ activeTool }),
}));

interface PrefsState {
  beginnerMode: boolean;
  toggleMode: () => void;
  /** Optional OpenAI-compatible endpoint for NL plans (§28, local-first). */
  llmEndpoint: string;
  llmModel: string;
  setLlm: (endpoint: string, model: string) => void;
}

/**
 * Read with one-time migration from pre-rename keys (dev-stage courtesy):
 * first launch after the rename carries `kreoda.*` forward and drops the
 * legacy `intentcad.*` entry, so endpoint/model survive the update.
 */
function storedString(newKey: string, oldKey: string): string {
  try {
    const current = localStorage.getItem(newKey);
    if (current !== null) return current;
    const legacy = localStorage.getItem(oldKey);
    if (legacy !== null) {
      localStorage.setItem(newKey, legacy);
      localStorage.removeItem(oldKey);
      return legacy;
    }
    return "";
  } catch {
    return "";
  }
}

function storedLlm(): { endpoint: string; model: string } {
  return {
    endpoint: storedString("kreoda.llmEndpoint", "intentcad.llmEndpoint"),
    model: storedString("kreoda.llmModel", "intentcad.llmModel"),
  };
}

const initialLlm = storedLlm();

export const usePreferencesStore = create<PrefsState>((set) => ({
  beginnerMode: true,
  toggleMode: () => set((s) => ({ beginnerMode: !s.beginnerMode })),
  llmEndpoint: initialLlm.endpoint,
  llmModel: initialLlm.model,
  setLlm: (endpoint, model) => {
    try {
      localStorage.setItem("kreoda.llmEndpoint", endpoint);
      localStorage.setItem("kreoda.llmModel", model);
    } catch {
      // Best-effort persistence.
    }
    set({ llmEndpoint: endpoint, llmModel: model });
  },
}));
