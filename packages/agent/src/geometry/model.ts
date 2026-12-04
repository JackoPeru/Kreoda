import type { CoreSession, Snapshot } from "../core/session.js";
import { displayedSolids } from "./display.js";

export interface ModelMetrics {
  bboxMm: [number, number, number, number, number, number] | null;
  volumeMm3: number;
  massKg: number;
  solids: number;
  bodies: number;
  features: { featureId: string; type: string; volumeMm3?: number; bboxMm?: number[]; solidCount?: number }[];
}

/** Aggregated metrics over displayed solids (body tips + instances), never
 * hidden source bodies left behind by a move/pattern/boolean. */
export async function modelMetrics(session: CoreSession, snapshot?: Snapshot, densityKgPerM3 = 0): Promise<ModelMetrics> {
  const snap = snapshot ?? (await session.snapshot());
  const displayed = displayedSolids(snap);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let volume = 0;
  let mass = 0;
  let solids = 0;
  const features: ModelMetrics["features"] = [];
  for (const d of displayed) {
    let bbox: number[] | undefined;
    let solidCount = 1;
    try {
      const b = await session.query<{ bboxMm: number[]; solidCount: number }>("getBoundingBox", { featureId: d.featureId });
      bbox = b.bboxMm;
      solidCount = Math.max(1, b.solidCount);
      solids += solidCount;
      for (let i = 0; i < 3; i++) {
        min[i] = Math.min(min[i]!, bbox[i]!);
        max[i] = Math.max(max[i]!, bbox[i + 3]!);
      }
    } catch {
      /* surface or unavailable */
    }
    try {
      const v = await session.query<{ volumeMm3: number }>("measureVolume", { featureId: d.featureId });
      volume += v.volumeMm3;
    } catch {
      /* surface */
    }
    if (densityKgPerM3 > 0) {
      try {
        const m = await session.query<{ massKg: number }>("measureMassProperties", { featureId: d.featureId, densityKgPerM3 });
        mass += m.massKg;
      } catch {
        /* no closed volume */
      }
    }
    features.push({ featureId: d.featureId, type: d.type, ...(d.volumeMm3 !== undefined ? { volumeMm3: d.volumeMm3 } : {}), ...(bbox ? { bboxMm: bbox } : {}), solidCount });
  }
  return {
    bboxMm: Number.isFinite(min[0]!) ? [min[0]!, min[1]!, min[2]!, max[0]!, max[1]!, max[2]!] : null,
    volumeMm3: volume,
    massKg: mass,
    solids,
    bodies: displayed.length,
    features,
  };
}
