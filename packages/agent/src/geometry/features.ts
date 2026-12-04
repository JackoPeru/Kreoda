import type { FeatureSummary } from "../core/session.js";

/** Canonical parameter slots, mirrored from native DescribeParams(). */
export const PARAM_SLOTS: Record<string, string[]> = {
  Box: ["widthMm", "heightMm", "depthMm"],
  Cylinder: ["radiusMm", "heightMm"],
  Sphere: ["radiusMm"],
  Extrude: ["distanceMm"],
  Revolve: ["angleDeg"],
  SurfaceExtrude: ["distanceMm"],
  SurfaceRevolve: [
    "angleDeg", "axisOriginXMm", "axisOriginYMm", "axisOriginZMm",
    "axisX", "axisY", "axisZ",
  ],
  SurfaceSew: ["toleranceMm"],
  SurfaceSewnSolid: ["toleranceMm"],
  SurfaceSweep: ["toleranceMm"],
  SurfaceOffset: ["distanceMm", "toleranceMm"],
  SurfaceThicken: ["thicknessMm", "toleranceMm"],
  SurfaceTrim: ["keepU", "keepV", "toleranceMm"],
  SurfaceExtend: ["distanceMm", "toleranceMm"],
  MoveFace: ["txMm", "tyMm", "tzMm", "rxDeg", "ryDeg", "rzDeg", "pxMm", "pyMm", "pzMm"],
  OffsetFace: ["distanceMm"],
  Hole: ["diameterMm", "depthMm"],
  HolePattern: ["diameterMm", "depthMm", "count"],
  Fillet: ["radiusMm"],
  Chamfer: ["distanceMm"],
  Shell: ["thicknessMm"],
  Instance: ["txMm", "tyMm", "tzMm", "rxDeg", "ryDeg", "rzDeg"],
  BodyPattern: ["count", "spacingMm"],
  CircularBodyPattern: ["count", "angleDeg"],
  Thread: ["majorDiameterMm", "pitchMm", "lengthMm", "internal"],
};

export function paramsRecord(feature: FeatureSummary): Record<string, number> {
  const slots = PARAM_SLOTS[feature.type] ?? [];
  const out: Record<string, number> = {};
  slots.forEach((slot, i) => {
    const v = feature.paramsMm[i];
    if (typeof v === "number") out[slot] = v;
  });
  if (feature.type === "HolePattern" && out["count"] === undefined) out["count"] = 1;
  return out;
}

export function paramSlotForAlias(type: string, alias: string): string | undefined {
  const slots = PARAM_SLOTS[type] ?? [];
  if (slots.includes(alias)) return alias;
  const aliases: Record<string, Record<string, string>> = {
    // KML is Z-up: box width=X, depth=Y, height=Z. Native Box slots are
    // widthMm=X, heightMm=Y, depthMm=Z.
    Box: { width: "widthMm", w: "widthMm", depth: "heightMm", d: "heightMm", height: "depthMm", h: "depthMm" },
    Cylinder: { radius: "radiusMm", r: "radiusMm", height: "heightMm", h: "heightMm" },
    Sphere: { radius: "radiusMm", r: "radiusMm" },
    Hole: { diameter: "diameterMm", d: "diameterMm", depth: "depthMm" },
    HolePattern: { diameter: "diameterMm", d: "diameterMm", depth: "depthMm", count: "count", n: "count" },
    Fillet: { radius: "radiusMm", r: "radiusMm" },
    Chamfer: { distance: "distanceMm", d: "distanceMm" },
    Shell: { thickness: "thicknessMm", t: "thicknessMm", wall: "thicknessMm" },
    Extrude: { distance: "distanceMm", h: "distanceMm" },
    Revolve: { angle: "angleDeg" },
    BodyPattern: { spacing: "spacingMm", count: "count" },
    CircularBodyPattern: { angle: "angleDeg", count: "count" },
    Instance: { x: "txMm", y: "tyMm", z: "tzMm" },
  };
  return aliases[type]?.[alias];
}

export function sanitizeFeatureId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "_").replace(/_+/g, "_");
  return cleaned.slice(0, 120) || "feature";
}

export function uniqueId(base: string, suffix: string, used: Set<string>): string {
  const root = sanitizeFeatureId(base);
  const cleanSuffix = sanitizeFeatureId(suffix);
  let id = `${root}__${cleanSuffix}`.slice(0, 128);
  let n = 2;
  while (used.has(id)) id = `${root}__${cleanSuffix}_${n++}`.slice(0, 128);
  used.add(id);
  return id;
}
