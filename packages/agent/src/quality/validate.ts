import type { CoreSession } from "../core/session.js";
import { loadRenderBodies } from "../render/service.js";
import { meshStats, type Finding } from "./print.js";
import { displayedSolids } from "../geometry/display.js";

export interface ValidateOptions {
  minWallMm?: number;
  densityKgPerM3?: number;
  maxThicknessSamples?: number;
  includeThickness?: boolean;
  includeInterference?: boolean;
  includeMesh?: boolean;
  featureId?: string;
}

export interface ValidationReport {
  ok: boolean;
  geometryValid: boolean;
  meshValid: boolean;
  revision: number;
  bodies: {
    featureId: string;
    type: string;
    volumeMm3?: number;
    bboxMm?: number[];
    brepValid: boolean;
    checks: { code: string; detail: string; ok: boolean }[];
    minimumThicknessMm?: number | null;
    mesh?: { triangles: number; boundaryEdges: number; nonManifoldEdges: number; degenerateTriangles: number; components: number };
  }[];
  interference: { pairs: unknown[]; basis: string } | null;
  findings: Finding[];
}

/** Deterministic quality gate: kernel B-Rep checks first, then derived mesh
 * and DFM facts. No LLM is involved in any measurement. */
export async function validateModel(session: CoreSession, opts: ValidateOptions = {}): Promise<ValidationReport> {
  const snap = await session.snapshot();
  const tips = opts.featureId
    ? snap.features.filter((f) => f.featureId === opts.featureId)
    : displayedSolids(snap).map((d) => {
        const f = snap.features.find((x) => x.featureId === d.featureId);
        return f ?? { featureId: d.featureId, type: d.type, paramsMm: [], dependsOn: [], expressions: {}, refExtra: "" };
      });
  const bodies: ValidationReport["bodies"] = [];
  const findings: Finding[] = [];
  let geometryValid = true;
  let meshValid = true;

  for (const tip of tips) {
    const body: ValidationReport["bodies"][number] = {
      featureId: tip.featureId,
      type: tip.type,
      ...(tip.volumeMm3 !== undefined ? { volumeMm3: tip.volumeMm3 } : {}),
      brepValid: false,
      checks: [],
    };
    try {
      const v = await session.query<{ valid: boolean; checks: { code: string; detail: string; ok: boolean }[] }>("validateFeature", { featureId: tip.featureId });
      body.brepValid = v.valid;
      body.checks = v.checks;
      if (!v.valid) {
        geometryValid = false;
        const failed = v.checks.filter((c) => !c.ok);
        findings.push({
          code: "GEOM_BREP_INVALID",
          severity: "error",
          scope: "geometry",
          basis: "exact",
          message: `B-Rep validation failed for ${tip.featureId}`,
          featureId: tip.featureId,
          bodyId: tip.bodyId,
          measured: failed,
          suggestions: ["inspect the failing feature parameters", "rebuild the feature chain", "export the previous checkpoint"],
        });
      }
    } catch (error) {
      body.brepValid = false;
      geometryValid = false;
      findings.push({
        code: "GEOM_VALIDATION_ERROR",
        severity: "error",
        scope: "geometry",
        basis: "exact",
        message: `B-Rep validation could not run: ${(error as Error).message}`,
        featureId: tip.featureId,
        bodyId: tip.bodyId,
      });
    }
    try {
      const b = await session.query<{ bboxMm: number[]; solidCount: number; geometryKind?: string }>("getBoundingBox", { featureId: tip.featureId });
      body.bboxMm = b.bboxMm;
      if (b.geometryKind === "surface") {
        findings.push({
          code: "GEOM_OPEN_SURFACE",
          severity: "warning",
          scope: "geometry",
          basis: "exact",
          message: `${tip.featureId} is a surface body without enclosed volume`,
          featureId: tip.featureId,
          bodyId: tip.bodyId,
          suggestions: ["thicken or sew the surface into a solid before printing"],
        });
      }
    } catch {
      /* bbox is optional for surface bodies */
    }
    if (opts.includeThickness || opts.minWallMm !== undefined) {
      try {
        const t = await session.query<{ minimumThicknessMm: number | null; basis: string; isGlobalMinimum: boolean }>(
          "measureMinimumThickness",
          { featureId: tip.featureId, ...(opts.maxThicknessSamples ? { maxSamples: opts.maxThicknessSamples } : {}) },
        );
        body.minimumThicknessMm = t.minimumThicknessMm;
        if (opts.minWallMm !== undefined && t.minimumThicknessMm !== null && t.minimumThicknessMm < opts.minWallMm) {
          findings.push({
            code: "GEOM_WALL_TOO_THIN",
            severity: "error",
            scope: "specification",
            basis: "exact",
            message: `minimum sampled thickness ${t.minimumThicknessMm.toFixed(3)} mm is below ${opts.minWallMm} mm`,
            featureId: tip.featureId,
            bodyId: tip.bodyId,
            measured: t.minimumThicknessMm,
            required: opts.minWallMm,
            suggestions: ["increase wall/shell thickness"],
          });
        }
      } catch (error) {
        findings.push({
          code: "GEOM_THICKNESS_UNAVAILABLE",
          severity: "info",
          scope: "geometry",
          basis: "exact",
          message: `thickness sampling unavailable: ${(error as Error).message}`,
          featureId: tip.featureId,
          bodyId: tip.bodyId,
        });
      }
    }
    bodies.push(body);
  }

  let interference: ValidationReport["interference"] = null;
  if ((opts.includeInterference ?? true) && tips.length > 1) {
    try {
      const r = await session.query<{ interferences: unknown[]; basis: string }>("measureInterferences", {
        featureIds: tips.map((t) => t.featureId),
        volumeToleranceMm3: 1e-6,
      });
      interference = { pairs: r.interferences, basis: r.basis };
      if (r.interferences.length > 0) {
        findings.push({
          code: "GEOM_INTERFERENCE",
          severity: "error",
          scope: "functional",
          basis: "exact",
          message: `${r.interferences.length} interfering body pair(s)`,
          measured: r.interferences,
          suggestions: ["separate the bodies", "cut the overlap", "adjust assembly mates"],
        });
      }
    } catch (error) {
      findings.push({
        code: "GEOM_INTERFERENCE_UNAVAILABLE",
        severity: "warning",
        scope: "geometry",
        basis: "exact",
        message: `interference analysis unavailable: ${(error as Error).message}`,
      });
    }
  }

  if (opts.includeMesh !== false) {
    try {
      const renderBodies = await loadRenderBodies(session);
      for (const b of renderBodies) {
        const s = meshStats(b.mesh);
        const body = bodies.find((x) => x.featureId === b.name || x.featureId === b.id);
        if (body) body.mesh = {
          triangles: s.triangles,
          boundaryEdges: s.boundaryEdges,
          nonManifoldEdges: s.nonManifoldEdges,
          degenerateTriangles: s.degenerateTriangles,
          components: s.components,
        };
        if (s.boundaryEdges > 0 || s.nonManifoldEdges > 0) {
          meshValid = false;
          findings.push({
            code: "GEOM_MESH_NON_MANIFOLD",
            severity: "error",
            scope: "geometry",
            basis: "exact",
            message: `derived mesh has ${s.boundaryEdges} boundary and ${s.nonManifoldEdges} non-manifold edges`,
            bodyId: b.id,
            measured: { boundaryEdges: s.boundaryEdges, nonManifoldEdges: s.nonManifoldEdges },
          });
        }
        if (s.degenerateTriangles > 0) {
          findings.push({
            code: "GEOM_MESH_DEGENERATE",
            severity: "warning",
            scope: "geometry",
            basis: "exact",
            message: `derived mesh has ${s.degenerateTriangles} degenerate triangles`,
            bodyId: b.id,
            measured: s.degenerateTriangles,
          });
        }
        if (s.components > 1) {
          findings.push({
            code: "GEOM_MULTIPLE_COMPONENTS",
            severity: "warning",
            scope: "geometry",
            basis: "heuristic",
            message: `derived mesh has ${s.components} closed components; verify they are intentionally connected`,
            bodyId: b.id,
            measured: s.components,
          });
        }
      }
    } catch (error) {
      findings.push({
        code: "GEOM_MESH_UNAVAILABLE",
        severity: "info",
        scope: "geometry",
        basis: "exact",
        message: `derived mesh unavailable: ${(error as Error).message}`,
      });
    }
  }

  return {
    ok: !findings.some((f) => f.severity === "error"),
    geometryValid,
    meshValid,
    revision: snap.revision,
    bodies,
    interference,
    findings,
  };
}

export function summarizeFindings(findings: Finding[]): { errors: number; warnings: number; info: number } {
  return {
    errors: findings.filter((f) => f.severity === "error").length,
    warnings: findings.filter((f) => f.severity === "warning").length,
    info: findings.filter((f) => f.severity === "info").length,
  };
}
