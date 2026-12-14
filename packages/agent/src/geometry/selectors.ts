import type { CoreSession, FeatureSummary } from "../core/session.js";

export interface EntitySummary {
  persistentId: string;
  persistentFaceId?: string;
  persistentEdgeId?: string;
  owner: string;
  featureId: string;
  ownerBody?: string;
  role: string;
  kind: "face" | "edge";
  description?: string;
  surfaceType?: string;
  curveType?: string;
  radiusMm?: number;
  areaMm2?: number;
  lengthMm?: number;
  normal?: [number, number, number];
  axis?: [number, number, number];
  originMm?: [number, number, number];
  centroidMm?: [number, number, number];
  bboxMm?: [number, number, number, number, number, number];
  ambiguous?: boolean;
  confidence?: number;
}

export interface HoleEntity {
  kind: "hole";
  persistentId: string;
  featureId: string;
  diameterMm: number;
  depthMm: number;
  depthMode: "throughAll" | "blind" | string;
  bodyId?: string;
  featureType: string;
}

export type ResolvedEntity = EntitySummary | HoleEntity;

export interface Selector {
  kind: "selector";
  family: "faces" | "edges" | "holes";
  terms: Term[];
  raw: string;
}

type Term = string | { name: string; args: unknown[]; kwargs: Record<string, unknown> };

export class SelectorError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "SelectorError";
  }
}

export function makeSelector(family: "faces" | "edges" | "holes", terms: Term[] = [], raw?: string): Selector {
  return {
    kind: "selector",
    family,
    terms,
    raw: raw ?? [family, ...terms.map((t) => (typeof t === "string" ? t : t.name))].join("."),
  } as Selector;
}

export function isDirectionalSelectorTerm(family: string, name: string | undefined): boolean {
  return (family === "faces" && (name === "parallel_to" || name === "perpendicular_to")) ||
    (family === "edges" && name === "parallel_to");
}

const norm = (v: readonly number[]): number => Math.hypot(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
const dot = (a: readonly number[], b: readonly number[]): number => (a[0]! * b[0]!) + (a[1]! * b[1]!) + (a[2]! * b[2]!);
const isParallel = (a: readonly number[] | undefined, b: readonly number[], tol = 1e-3): boolean => {
  if (!a) return false;
  const ma = norm(a);
  const mb = norm(b);
  if (ma === 0 || mb === 0) return false;
  return Math.abs(dot(a, b) / (ma * mb)) >= 1 - tol;
};
const isPerpendicular = (a: readonly number[] | undefined, b: readonly number[], tol = 1e-3): boolean => {
  if (!a) return false;
  const ma = norm(a);
  const mb = norm(b);
  if (ma === 0 || mb === 0) return false;
  return Math.abs(dot(a, b) / (ma * mb)) <= tol;
};

function sameBoxBoundary(edge: readonly number[] | undefined, box: readonly number[] | undefined, tol: number): boolean {
  if (!edge || !box) return false;
  return [0, 1, 2].some((i) => {
    const e0 = edge[i]!;
    const e1 = edge[i + 3]!;
    return Math.abs(e0 - box[i]!) <= tol || Math.abs(e1 - box[i + 3]!) <= tol;
  });
}

export interface SelectorContext {
  session: CoreSession;
  /** Current shape tip whose topology selectors resolve against. */
  featureId: string;
  snapshot: () => Promise<{ features: FeatureSummary[] }>;
}

export async function resolveSelector(ctx: SelectorContext, selector: Selector): Promise<ResolvedEntity[]> {
  if (selector.family === "holes") return resolveHoles(ctx, selector);

  const filters: Record<string, unknown> = { featureId: ctx.featureId };
  const terms = selector.terms.filter((t): t is Extract<Term, object> => typeof t !== "string");
  const names = new Set(selector.terms.filter((t): t is string => typeof t === "string"));
  const directions: { axis: number[]; perpendicular: boolean }[] = [];

  if (selector.family === "faces") {
    if (names.has("planar")) filters["surfaceType"] = "plane";
    if (names.has("cylindrical")) filters["surfaceType"] = "cylinder";
    if (names.has("spherical")) filters["surfaceType"] = "sphere";
    if (names.has("conical")) filters["surfaceType"] = "cone";
    if (names.has("toric")) filters["surfaceType"] = "torus";
  } else {
    if (names.has("circular")) filters["curveType"] = "circle";
    if (names.has("linear") || names.has("vertical") || names.has("horizontal")) filters["curveType"] = "line";
  }

  for (const term of terms) {
    const key = term.name;
    if (isDirectionalSelectorTerm(selector.family, key)) {
      const axis = term.args[0] ?? term.kwargs["axis"];
      if (!Array.isArray(axis) || axis.length !== 3 || !axis.every((v) => typeof v === "number" && Number.isFinite(v)) || !axis.some((v) => v !== 0)) {
        throw new SelectorError("SELECTOR_BAD_ARG", `${selector.raw}: ${key} requires a finite nonzero axis, e.g. axis.z`);
      }
      const scale = Math.max(...axis.map(Math.abs));
      directions.push({ axis: axis.map((v) => v / scale), perpendicular: key === "perpendicular_to" });
      continue;
    }
    // Filters may be attached to a preset call: faces.cylindrical(d=6).
    const radius = term.kwargs["radius"] ?? (term.name === "radius" ? term.args[0] : undefined);
    const diameter = term.kwargs["diameter"] ?? term.kwargs["d"] ?? (term.name === "diameter" ? term.args[0] : undefined);
    if (radius !== undefined || diameter !== undefined) {
      const value = Number(radius ?? diameter);
      if (!Number.isFinite(value) || value <= 0) throw new SelectorError("SELECTOR_BAD_ARG", `${selector.raw}: radius/diameter must be positive`);
      filters["radiusMm"] = radius !== undefined ? value : value / 2;
      if (names.has("cylindrical")) filters["surfaceType"] = "cylinder";
    }
  }

  const method = selector.family === "faces" ? "findFaces" : "findEdges";
  // findFaces rejects unknown keys; only feed the supported subset.
  const allowed: Record<string, unknown> = {};
  for (const k of ["featureId", "surfaceType", "curveType", "radiusMm", "depth"]) {
    if (filters[k] !== undefined) allowed[k] = filters[k];
  }
  const result = await ctx.session.query<Record<string, EntitySummary[]>>(method, allowed);
  let items = result[selector.family] ?? [];

  if (selector.family === "faces") {
    if (names.has("top") || names.has("bottom")) {
      items = items.filter((f) => f.surfaceType === "plane" && isParallel(f.normal, [0, 0, 1]));
      if (items.length > 0) {
        const zs = items.map((f) => f.centroidMm?.[2] ?? 0);
        const target = names.has("top") ? Math.max(...zs) : Math.min(...zs);
        items = items.filter((f) => Math.abs((f.centroidMm?.[2] ?? 0) - target) <= 1e-3);
      }
    }
    if (names.has("side")) {
      items = items.filter((f) => f.surfaceType === "plane" && isPerpendicular(f.normal, [0, 0, 1], 1e-4));
    }
  } else {
    if (names.has("vertical")) items = items.filter((e) => e.curveType !== "circle" && isParallel(e.axis, [0, 0, 1]));
    if (names.has("horizontal")) items = items.filter((e) => e.curveType !== "circle" && isPerpendicular(e.axis, [0, 0, 1]));
    if (names.has("top") || names.has("bottom")) {
      // A boundary loop edge is one entity; its bbox centre distinguishes the
      // top/bottom rim from vertical seam edges.
      const zs = items.map((e) => ((e.bboxMm?.[2] ?? 0) + (e.bboxMm?.[5] ?? 0)) / 2);
      const target = names.has("top") ? Math.max(...zs) : Math.min(...zs);
      items = items.filter((e) => Math.abs(((e.bboxMm?.[2] ?? 0) + (e.bboxMm?.[5] ?? 0)) / 2 - target) <= 1e-3);
    }
    if (names.has("outer") || names.has("inner")) {
      let bbox: number[] | undefined;
      try {
        const b = await ctx.session.query<{ bboxMm: number[] }>("getBoundingBox", { featureId: ctx.featureId });
        bbox = b.bboxMm;
      } catch {
        bbox = undefined;
      }
      const tol = 0.05;
      if (bbox) {
        items = items.filter((e) => sameBoxBoundary(e.bboxMm, bbox, tol));
        if (names.has("inner")) {
          // Inner = not touching the outer box boundary; preserve the
          // boundary-touching complement for models that have interior edges.
          items = (result[selector.family] ?? []).filter((e) => !sameBoxBoundary(e.bboxMm, bbox, tol));
        }
      }
    }
  }

  const angleToleranceRad = Math.PI / 1800;
  for (const { axis, perpendicular } of directions) {
    items = items.filter((item) => {
      const direction = selector.family === "faces" ? item.normal : item.curveType === "line" ? item.axis : undefined;
      return perpendicular
        ? isPerpendicular(direction, axis, Math.sin(angleToleranceRad))
        : isParallel(direction, axis, 1 - Math.cos(angleToleranceRad));
    });
  }

  if (items.length === 0) {
    throw new SelectorError("SELECTOR_EMPTY", `${selector.raw} matched no ${selector.family} on ${ctx.featureId}`, {
      featureId: ctx.featureId,
      selector: selector.raw,
      hint: "Run inspect with action=faces or edges to list available topology.",
    });
  }
  return items;
}

async function resolveHoles(ctx: SelectorContext, selector: Selector): Promise<HoleEntity[]> {
  const snap = await ctx.snapshot();
  const owner = snap.features.find((f) => f.featureId === ctx.featureId);
  const bodyId = owner?.bodyId;
  const holes: HoleEntity[] = [];
  for (const f of snap.features) {
    if (f.type !== "Hole" && f.type !== "HolePattern") continue;
    if (bodyId && f.bodyId !== bodyId) continue;
    const diameter = f.paramsMm[0] ?? 0;
    const depth = f.paramsMm[1] ?? 0;
    const count = f.type === "HolePattern" ? Math.max(1, Math.round(f.paramsMm[2] ?? 1)) : 1;
    for (let i = 0; i < count; i++) {
      holes.push({
        kind: "hole",
        persistentId: count > 1 ? `${f.featureId}#${i + 1}` : f.featureId,
        featureId: f.featureId,
        diameterMm: diameter,
        depthMm: depth,
        depthMode: depth > 0 ? "blind" : "throughAll",
        ...(bodyId ? { bodyId } : {}),
        featureType: f.type,
      });
    }
  }
  let wantDiameter: number | undefined;
  for (const term of selector.terms) {
    if (typeof term === "string") continue;
    const raw = term.name === "diameter" || term.name === "d" ? term.args[0] : term.kwargs["diameter"] ?? term.kwargs["d"];
    if (raw !== undefined) {
      const want = Number(raw);
      if (!Number.isFinite(want) || want <= 0) throw new SelectorError("SELECTOR_BAD_ARG", `${selector.raw}: diameter must be positive`);
      wantDiameter = want;
    }
  }
  const filtered = wantDiameter === undefined ? holes : holes.filter((h) => Math.abs(h.diameterMm - wantDiameter) <= 1e-6);
  if (filtered.length === 0) {
    throw new SelectorError("SELECTOR_EMPTY", `${selector.raw} matched no holes on ${ctx.featureId}`, {
      availableHoles: holes.map((h) => ({ id: h.persistentId, diameterMm: h.diameterMm })),
    });
  }
  return filtered;
}

/** A face frame plus its true local extents, derived from the same B-Rep. */
export interface FaceFrameExtents {
  faceId: string;
  originMm: [number, number, number];
  xAxis: [number, number, number];
  yAxis: [number, number, number];
  normal: [number, number, number];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  centerX: number;
  centerY: number;
}

export async function faceFrameExtents(
  session: CoreSession,
  featureId: string,
  faceId: string,
): Promise<FaceFrameExtents> {
  const cut = faceId.indexOf(":");
  const role = cut >= 0 ? faceId.slice(cut + 1) : faceId;
  const frame = await session.faceInfo(featureId, role);
  const mesh = await session.mesh(featureId, 1);
  const range = mesh.faces.find((f) => f.persistentFaceId === faceId);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  if (range) {
    for (let t = range.triangleStart; t < range.triangleStart + range.triangleCount; t++) {
      for (let k = 0; k < 3; k++) {
        const vi = mesh.indices[t * 3 + k];
        if (vi === undefined) continue;
        const dx = (mesh.positions[vi * 3] ?? 0) - frame.originMm[0];
        const dy = (mesh.positions[vi * 3 + 1] ?? 0) - frame.originMm[1];
        const dz = (mesh.positions[vi * 3 + 2] ?? 0) - frame.originMm[2];
        const x = dx * frame.xAxis[0] + dy * frame.xAxis[1] + dz * frame.xAxis[2];
        const y = dx * frame.yAxis[0] + dy * frame.yAxis[1] + dz * frame.yAxis[2];
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
  }
  if (!Number.isFinite(minX)) {
    throw new SelectorError("FACE_FRAME_FAILED", `no tessellated range for ${faceId}`);
  }
  return {
    faceId,
    originMm: frame.originMm,
    xAxis: frame.xAxis,
    yAxis: frame.yAxis,
    normal: frame.normal,
    minX,
    maxX,
    minY,
    maxY,
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
  };
}

/** Stable, token-cheap listing used by inspect selectors. */
export function compactEntity(e: ResolvedEntity): Record<string, unknown> {
  if (e.kind === "hole") {
    return { id: e.persistentId, type: "hole", d: e.diameterMm, depth: e.depthMm, mode: e.depthMode };
  }
  return {
    id: e.persistentId,
    type: e.kind,
    ...(e.surfaceType ? { surface: e.surfaceType } : {}),
    ...(e.curveType ? { curve: e.curveType } : {}),
    ...(e.radiusMm !== undefined ? { r: e.radiusMm } : {}),
    ...(e.areaMm2 !== undefined ? { area: round(e.areaMm2) } : {}),
    ...(e.lengthMm !== undefined ? { length: round(e.lengthMm) } : {}),
    ...(e.normal ? { normal: e.normal.map(round) } : {}),
    ...(e.axis ? { axis: e.axis.map(round) } : {}),
    ...(e.ambiguous ? { ambiguous: true } : {}),
  };
}

const round = (v: number): number => Math.round(v * 1e6) / 1e6;
