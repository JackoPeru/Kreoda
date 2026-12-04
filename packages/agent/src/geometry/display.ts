import type { Snapshot } from "../core/session.js";

export interface DisplayedSolid {
  featureId: string;
  type: string;
  bodyId?: string;
  isInstance: boolean;
  volumeMm3?: number;
}

/**
 * The visible solids in a headless session: visible body tips plus displayed
 * Instance features. Instances are reference-shaped solids (NonBody in the
 * body store) but must render, validate and export like any other body.
 */
export function displayedSolids(snapshot: Snapshot): DisplayedSolid[] {
  const out: DisplayedSolid[] = [];
  const seen = new Set<string>();
  for (const f of snapshot.features) {
    if (f.hidden) continue;
    if (f.bodyTip && f.bodyVisible !== false) {
      out.push({ featureId: f.featureId, type: f.type, ...(f.bodyId ? { bodyId: f.bodyId } : {}), isInstance: false, ...(f.volumeMm3 !== undefined ? { volumeMm3: f.volumeMm3 } : {}) });
      seen.add(f.featureId);
    }
  }
  for (const f of snapshot.features) {
    if (f.hidden) continue;
    if (f.type !== "Instance" || seen.has(f.featureId) || f.geometryCurrent === false) continue;
    out.push({ featureId: f.featureId, type: f.type, isInstance: true, ...(f.volumeMm3 !== undefined ? { volumeMm3: f.volumeMm3 } : {}) });
    seen.add(f.featureId);
  }
  return out;
}

/** Coarse count of actual B-Rep solids represented by a displayed solid. */
export function displayedSolidCount(feature: { featureId: string; type: string }): number {
  if (feature.type === "BodyPattern" || feature.type === "CircularBodyPattern") {
    // The pattern record itself does not carry the count in this DTO; the
    // caller can query getBoundingBox, which reports solidCount.
    return 1;
  }
  return 1;
}
