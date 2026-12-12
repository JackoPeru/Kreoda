import type { MeshData } from "../core/flatbuffers.js";
import type { RenderBody } from "../render/raster.js";

export type Severity = "error" | "warning" | "info";
export type Basis = "exact" | "heuristic" | "estimate";

export interface Finding {
  code: string;
  severity: Severity;
  scope: "geometry" | "specification" | "functional" | "print";
  basis: Basis;
  message: string;
  featureId?: string;
  bodyId?: string;
  entityId?: string;
  measured?: unknown;
  required?: unknown;
  suggestions?: string[];
}

export interface MeshStats {
  triangles: number;
  vertices: number;
  areaMm2: number;
  volumeMm3: number;
  bboxMm: [number, number, number, number, number, number];
  degenerateTriangles: number;
  boundaryEdges: number;
  nonManifoldEdges: number;
  components: number;
  eulerCharacteristic: number;
}

// Float32 tessellation seams can differ by ~1e-5 mm; 1e-4 is still far below
// any real feature and keeps closed meshes from looking open.
const quant = (v: number): string => (Math.round(v * 1e4) / 1e4).toFixed(4);

export function meshStats(mesh: MeshData): MeshStats {
  const pos = mesh.positions;
  const idx = mesh.indices;
  const tris = Math.floor(idx.length / 3);
  let area = 0;
  let volume = 0;
  let degenerate = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const edges = new Map<string, { count: number; triangle: number }>();
  const positionMultiplicity = new Map<string, number>();
  const usedVertices = new Set<number>();
  const parents = new Int32Array(tris).fill(-1);
  let components = 0;
  const root = (triangle: number) => {
    while (parents[triangle] !== triangle) {
      parents[triangle] = parents[parents[triangle]!]!;
      triangle = parents[triangle]!;
    }
    return triangle;
  };
  let boundary = 0;
  let nonManifold = 0;
  for (let t = 0; t < tris; t++) {
    const ia = idx[t * 3]!;
    const ib = idx[t * 3 + 1]!;
    const ic = idx[t * 3 + 2]!;
    const ax = pos[ia * 3]!, ay = pos[ia * 3 + 1]!, az = pos[ia * 3 + 2]!;
    const bx = pos[ib * 3]!, by = pos[ib * 3 + 1]!, bz = pos[ib * 3 + 2]!;
    const cx = pos[ic * 3]!, cy = pos[ic * 3 + 1]!, cz = pos[ic * 3 + 2]!;
    for (const [x, y, z] of [[ax, ay, az], [bx, by, bz], [cx, cy, cz]] as number[][]) {
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k]!, [x, y, z][k]!);
        max[k] = Math.max(max[k]!, [x, y, z][k]!);
      }
    }
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const triArea = Math.hypot(nx, ny, nz) / 2;
    const hasArea = triArea >= 1e-10;
    area += triArea;
    if (triArea < 1e-10) degenerate++;
    // Tessellated faces can carry per-face winding; orient the tetrahedral
    // contribution with the outward vertex normal so the divergence volume
    // is not corrupted by mixed face orientation.
    let contribution = (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    if (mesh.normals.length >= (ia + 1) * 3) {
      const navg = [0, 1, 2].map((k) =>
        (mesh.normals[ia * 3 + k] ?? 0) + (mesh.normals[ib * 3 + k] ?? 0) + (mesh.normals[ic * 3 + k] ?? 0),
      );
      if (nx * navg[0]! + ny * navg[1]! + nz * navg[2]! < 0) contribution = -contribution;
    }
    volume += contribution;
    for (const [i, j] of [[ia, ib], [ib, ic], [ic, ia]] as [number, number][]) {
      const a = `${quant(pos[i * 3]!)},${quant(pos[i * 3 + 1]!)},${quant(pos[i * 3 + 2]!)}`;
      const b = `${quant(pos[j * 3]!)},${quant(pos[j * 3 + 1]!)},${quant(pos[j * 3 + 2]!)}`;
      if (a === b) continue; // pole seam duplicate: zero-length, not an open edge
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      let edge = edges.get(key);
      if (!edge) {
        edge = { count: 0, triangle: -1 };
        edges.set(key, edge);
      }
      edge.count++;
      usedVertices.add(i);
      usedVertices.add(j);
      if (!hasArea) continue;
      // The same geometric edge can belong to distinct face-local indices.
      // Vertex-only contacts must not join separate surface components.
      if (parents[t] === -1) {
        parents[t] = t;
        components++;
      }
      if (edge.triangle === -1) edge.triangle = t;
      const current = root(t);
      const neighbour = root(edge.triangle);
      if (current !== neighbour) {
        parents[current] = neighbour;
        components--;
      }
    }
  }
  // Count how many indexed vertices share a position. Sphere poles are split
  // into several identical vertices by OCCT tessellation; that creates a
  // high-valence seam edge in index space but not an open/non-manifold solid.
  for (let i = 0; i < pos.length / 3; i++) {
    const k = `${quant(pos[i * 3]!)},${quant(pos[i * 3 + 1]!)},${quant(pos[i * 3 + 2]!)}`;
    positionMultiplicity.set(k, (positionMultiplicity.get(k) ?? 0) + 1);
  }
  for (const [key, { count }] of edges) {
    if (count === 1) boundary++;
    else if (count > 2) {
      const [a, b] = key.split("|");
      const seam = (a && (positionMultiplicity.get(a) ?? 1) > 1) || (b && (positionMultiplicity.get(b) ?? 1) > 1);
      if (!seam) nonManifold++;
    }
  }
  const euler = (usedVertices.size || mesh.positions.length / 3) - edges.size + tris;
  return {
    triangles: tris,
    vertices: mesh.positions.length / 3,
    areaMm2: area,
    volumeMm3: Math.abs(volume),
    bboxMm: [min[0]!, min[1]!, min[2]!, max[0]!, max[1]!, max[2]!],
    degenerateTriangles: degenerate,
    boundaryEdges: boundary,
    nonManifoldEdges: nonManifold,
    components,
    eulerCharacteristic: euler,
  };
}

export interface MeshFinding extends Finding {
  triangleMask?: Uint8Array;
}

export interface PrintProfile {
  id: string;
  name: string;
  technology: "FDM";
  bedMm: { x: number; y: number; z: number };
  nozzleMm: number;
  layerHeightMm: number;
  minWallMm: number;
  minFeatureMm: number;
  maxOverhangDeg: number;
  materials: Record<string, { name: string; densityKgPerM3: number; nozzleTempC: number; bedTempC: number }>;
}

export interface PrintCheckOptions {
  profile: PrintProfile;
  material: string;
  minWallMm?: number;
  overhangDeg?: number;
  bedMarginMm?: number;
  exactMinimumThicknessMm?: number | null;
  centerOfMassMm?: [number, number, number] | null;
  interferenceCount?: number;
}

export function checkMeshForPrint(body: RenderBody, opts: PrintCheckOptions): MeshFinding[] {
  const mesh = body.mesh;
  const stats = meshStats(mesh);
  const findings: MeshFinding[] = [];
  const profile = opts.profile;
  const overhangDeg = opts.overhangDeg ?? profile.maxOverhangDeg;
  const cosLimit = Math.cos((overhangDeg * Math.PI) / 180);
  const wall = opts.minWallMm ?? profile.minWallMm;
  const minFeature = profile.minFeatureMm;
  const margin = opts.bedMarginMm ?? 0;
  const bbox = stats.bboxMm;
  const size = [bbox[3] - bbox[0], bbox[4] - bbox[1], bbox[5] - bbox[2]];

  if (stats.nonManifoldEdges > 0 || stats.boundaryEdges > 0) {
    findings.push({
      code: "PRINT_MESH_NOT_MANIFOLD",
      severity: "error",
      scope: "geometry",
      basis: "exact",
      message: "derived mesh is not a closed 2-manifold",
      bodyId: body.id,
      measured: { boundaryEdges: stats.boundaryEdges, nonManifoldEdges: stats.nonManifoldEdges },
      suggestions: ["validate the B-Rep solid and re-tessellate with a finer tolerance"],
    });
  }
  if (stats.degenerateTriangles > 0) {
    findings.push({
      code: "PRINT_MESH_DEGENERATE",
      severity: "warning",
      scope: "geometry",
      basis: "exact",
      message: "derived mesh contains degenerate triangles",
      bodyId: body.id,
      measured: stats.degenerateTriangles,
      suggestions: ["heal the source B-Rep or reduce tessellation tolerance"],
    });
  }
  if (size[0]! + margin * 2 > profile.bedMm.x || size[1]! + margin * 2 > profile.bedMm.y || size[2]! + margin * 2 > profile.bedMm.z) {
    findings.push({
      code: "PRINT_BED_EXCEEDED",
      severity: "error",
      scope: "functional",
      basis: "exact",
      message: `part ${size.map((s) => s.toFixed(1)).join("×")} mm exceeds the ${profile.name} build volume`,
      bodyId: body.id,
      measured: size,
      required: [profile.bedMm.x, profile.bedMm.y, profile.bedMm.z],
      suggestions: ["split the part", "choose a larger printer", "rotate the part to fit"],
    });
  }
  if (opts.exactMinimumThicknessMm !== undefined && opts.exactMinimumThicknessMm !== null) {
    if (opts.exactMinimumThicknessMm < wall) {
      findings.push({
        code: "PRINT_WALL_TOO_THIN",
        severity: "error",
        scope: "print",
        basis: "exact",
        message: `sampled B-Rep minimum thickness ${opts.exactMinimumThicknessMm.toFixed(3)} mm is below the ${wall} mm wall limit`,
        bodyId: body.id,
        measured: opts.exactMinimumThicknessMm,
        required: wall,
        suggestions: ["increase the shell/wall thickness", "remove the thin feature", "use a smaller nozzle"],
      });
    } else if (opts.exactMinimumThicknessMm < wall * 1.25) {
      findings.push({
        code: "PRINT_WALL_MARGINAL",
        severity: "warning",
        scope: "print",
        basis: "exact",
        message: `minimum thickness ${opts.exactMinimumThicknessMm.toFixed(3)} mm is close to the ${wall} mm limit`,
        bodyId: body.id,
        measured: opts.exactMinimumThicknessMm,
        required: wall,
      });
    }
  }

  let downArea = 0;
  let overhangArea = 0;
  let bridgeArea = 0;
  const mask = new Uint8Array(Math.floor(mesh.indices.length / 3));
  const triCentroids: { x: number; y: number; z: number; area: number; down: boolean }[] = [];
  for (let t = 0; t < mask.length; t++) {
    const ia = mesh.indices[t * 3]!, ib = mesh.indices[t * 3 + 1]!, ic = mesh.indices[t * 3 + 2]!;
    const ax = mesh.positions[ia * 3]!, ay = mesh.positions[ia * 3 + 1]!, az = mesh.positions[ia * 3 + 2]!;
    const bx = mesh.positions[ib * 3]!, by = mesh.positions[ib * 3 + 1]!, bz = mesh.positions[ib * 3 + 2]!;
    const cx = mesh.positions[ic * 3]!, cy = mesh.positions[ic * 3 + 1]!, cz = mesh.positions[ic * 3 + 2]!;
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-12) continue;
    const area = len / 2;
    const nzn = nz / len;
    const cxAvg = (ax + bx + cx) / 3;
    const cyAvg = (ay + by + cy) / 3;
    const czAvg = (az + bz + cz) / 3;
    const down = nzn < -cosLimit;
    triCentroids.push({ x: cxAvg, y: cyAvg, z: czAvg, area, down });
    if (nzn < -1e-3) downArea += area;
    if (down) {
      overhangArea += area;
      mask[t] = 1;
      const nearHorizontal = nzn < -0.98;
      if (nearHorizontal) {
        // Bridge candidate: no triangle below the centroid within 2 mm.
        let support = false;
        for (let s = 0; s < triCentroids.length && s < 4000; s += 1) {
          const c = triCentroids[s]!;
          if (Math.abs(c.x - cxAvg) < 0.5 && Math.abs(c.y - cyAvg) < 0.5 && c.z < czAvg - 0.2) {
            support = true;
            break;
          }
        }
        if (!support) {
          bridgeArea += area;
          mask[t] = 2;
        }
      }
    }
  }
  if (overhangArea > 0.01) {
    const pct = (overhangArea / Math.max(stats.areaMm2, 1e-9)) * 100;
    findings.push({
      code: "PRINT_OVERHANG",
      severity: pct > 15 ? "warning" : "info",
      scope: "print",
      basis: "heuristic",
      message: `downward-facing area ${overhangArea.toFixed(1)} mm² (${pct.toFixed(1)}%) exceeds ${overhangDeg}°; supports may be required`,
      bodyId: body.id,
      measured: { overhangAreaMm2: overhangArea, percent: pct },
      required: `<= ${overhangDeg}°`,
      suggestions: ["reorient the part", "add chamfers/fillets to overhangs", "enable supports"],
      triangleMask: mask,
    });
  }
  if (bridgeArea > 0.01) {
    findings.push({
      code: "PRINT_BRIDGE_CANDIDATE",
      severity: "info",
      scope: "print",
      basis: "heuristic",
      message: `horizontal unsupported area ${bridgeArea.toFixed(1)} mm² may bridge; verify with the slicer`,
      bodyId: body.id,
      measured: bridgeArea,
      triangleMask: mask,
    });
  }

  // Analytic feature detail from the parameters visible in the mesh face
  // ranges is not available here; the caller adds exact B-Rep findings.
  if (stats.components > 1) {
    findings.push({
      code: "PRINT_MULTIPLE_SHELLS",
      severity: "warning",
      scope: "print",
      basis: "heuristic",
      message: `body mesh has ${stats.components} edge-connected components; inspect the shells and cavities`,
      bodyId: body.id,
      measured: stats.components,
      suggestions: ["inspect cavities and remove trapped volumes", "verify the part is a single printable solid"],
    });
  }

  const material = profile.materials[opts.material];
  if (material) {
    const mass = (stats.volumeMm3 / 1000) * (material.densityKgPerM3 / 1e6);
    findings.push({
      code: "PRINT_MASS_ESTIMATE",
      severity: "info",
      scope: "print",
      basis: "estimate",
      message: `volume ${(stats.volumeMm3 / 1000).toFixed(2)} cm³, estimated mass ${(mass * 1000).toFixed(1)} g in ${material.name} (solid, no infill)`,
      bodyId: body.id,
      measured: { volumeMm3: stats.volumeMm3, massG: mass * 1000, densityKgPerM3: material.densityKgPerM3 },
    });
  }

  if (stats.volumeMm3 > 0 && opts.centerOfMassMm) {
    const com = opts.centerOfMassMm;
    const bottom = collectBottomHull(mesh, bbox[2] + 0.5);
    if (bottom.length >= 3) {
      const hull = convexHull2D(bottom);
      const inside = pointInHull([com[0], com[1]], hull);
      if (!inside) {
        findings.push({
          code: "PRINT_UNSTABLE",
          severity: "warning",
          scope: "functional",
          basis: "heuristic",
          message: "centre of mass projects outside the bottom support hull; the part may tip",
          bodyId: body.id,
          measured: com,
          suggestions: ["add a base/brim", "reorient the part", "move mass toward the support footprint"],
        });
      } else {
        const height = Math.max(0.1, com[2] - bbox[2]);
        const d = distanceToHullBoundary([com[0], com[1]], hull);
        const tipAngle = (Math.atan2(d, height) * 180) / Math.PI;
        findings.push({
          code: "PRINT_STABILITY_ESTIMATE",
          severity: "info",
          scope: "functional",
          basis: "estimate",
          message: `static tipping angle ≈ ${tipAngle.toFixed(1)}° (ignores adhesion and dynamic loads)`,
          bodyId: body.id,
          measured: { tippingAngleDeg: tipAngle, comMm: com },
        });
      }
    }
  }
  if (minFeature > 0 && size[0]! < minFeature && size[1]! < minFeature && size[2]! < minFeature) {
    findings.push({
      code: "PRINT_FEATURE_TOO_SMALL",
      severity: "warning",
      scope: "print",
      basis: "heuristic",
      message: `body is smaller than the ${minFeature} mm detail limit of ${profile.name}`,
      bodyId: body.id,
      measured: size,
      required: minFeature,
    });
  }
  return findings;
}

function collectBottomHull(mesh: MeshData, zLimit: number): [number, number][] {
  const pts: [number, number][] = [];
  for (let i = 0; i < mesh.positions.length / 3; i++) {
    const z = mesh.positions[i * 3 + 2]!;
    if (z <= zLimit) pts.push([mesh.positions[i * 3]!, mesh.positions[i * 3 + 1]!]);
  }
  return pts;
}

function convexHull2D(points: [number, number][]): [number, number][] {
  const pts = [...points].sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]));
  const cross = (o: [number, number], a: [number, number], b: [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

function pointInHull(p: [number, number], hull: [number, number][]): boolean {
  if (hull.length < 3) return false;
  let sign = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    const c = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    if (Math.abs(c) < 1e-9) continue;
    const s = c > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

function distanceToHullBoundary(p: [number, number], hull: [number, number][]): number {
  let best = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    const vx = b[0] - a[0], vy = b[1] - a[1];
    const wx = p[0] - a[0], wy = p[1] - a[1];
    const len2 = vx * vx + vy * vy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2));
    best = Math.min(best, Math.hypot(p[0] - (a[0] + vx * t), p[1] - (a[1] + vy * t)));
  }
  return best;
}

export const PRINT_PROFILES: Record<string, PrintProfile> = {
  "bambu-x1c": {
    id: "bambu-x1c", name: "Bambu Lab X1 Carbon", technology: "FDM",
    bedMm: { x: 256, y: 256, z: 256 }, nozzleMm: 0.4, layerHeightMm: 0.2,
    minWallMm: 0.8, minFeatureMm: 0.4, maxOverhangDeg: 45,
    materials: {
      pla: { name: "PLA", densityKgPerM3: 1240, nozzleTempC: 220, bedTempC: 60 },
      petg: { name: "PETG", densityKgPerM3: 1270, nozzleTempC: 255, bedTempC: 80 },
      abs: { name: "ABS", densityKgPerM3: 1040, nozzleTempC: 270, bedTempC: 100 },
    },
  },
  "bambu-p1s": {
    id: "bambu-p1s", name: "Bambu Lab P1S", technology: "FDM",
    bedMm: { x: 256, y: 256, z: 256 }, nozzleMm: 0.4, layerHeightMm: 0.2,
    minWallMm: 0.8, minFeatureMm: 0.4, maxOverhangDeg: 45,
    materials: {
      pla: { name: "PLA", densityKgPerM3: 1240, nozzleTempC: 220, bedTempC: 60 },
      petg: { name: "PETG", densityKgPerM3: 1270, nozzleTempC: 255, bedTempC: 80 },
    },
  },
  "bambu-a1": {
    id: "bambu-a1", name: "Bambu Lab A1", technology: "FDM",
    bedMm: { x: 256, y: 256, z: 256 }, nozzleMm: 0.4, layerHeightMm: 0.2,
    minWallMm: 0.8, minFeatureMm: 0.4, maxOverhangDeg: 45,
    materials: {
      pla: { name: "PLA", densityKgPerM3: 1240, nozzleTempC: 220, bedTempC: 60 },
    },
  },
  "prusa-mk4": {
    id: "prusa-mk4", name: "Prusa MK4", technology: "FDM",
    bedMm: { x: 250, y: 210, z: 220 }, nozzleMm: 0.4, layerHeightMm: 0.2,
    minWallMm: 0.8, minFeatureMm: 0.4, maxOverhangDeg: 45,
    materials: {
      pla: { name: "PLA", densityKgPerM3: 1240, nozzleTempC: 215, bedTempC: 60 },
      petg: { name: "PETG", densityKgPerM3: 1270, nozzleTempC: 240, bedTempC: 85 },
    },
  },
  "generic-fdm": {
    id: "generic-fdm", name: "Generic 220×220×250 FDM", technology: "FDM",
    bedMm: { x: 220, y: 220, z: 250 }, nozzleMm: 0.4, layerHeightMm: 0.2,
    minWallMm: 0.8, minFeatureMm: 0.4, maxOverhangDeg: 45,
    materials: {
      pla: { name: "PLA", densityKgPerM3: 1240, nozzleTempC: 210, bedTempC: 60 },
    },
  },
};

export interface OrientationScore {
  orientation: string;
  rotation: [number, number, number];
  overhangAreaMm2: number;
  heightMm: number;
  fitsBed: boolean;
  score: number;
}

export function suggestOrientations(body: RenderBody, profile: PrintProfile): OrientationScore[] {
  const stats = meshStats(body.mesh);
  const dims = [stats.bboxMm[3] - stats.bboxMm[0], stats.bboxMm[4] - stats.bboxMm[1], stats.bboxMm[5] - stats.bboxMm[2]];
  const rotations: { name: string; rot: [number, number, number]; up: number }[] = [
    { name: "as-designed (+Z up)", rot: [0, 0, 0], up: 2 },
    { name: "lay +X up", rot: [0, 90, 0], up: 0 },
    { name: "lay +Y up", rot: [90, 0, 0], up: 1 },
    { name: "flip -Z up", rot: [180, 0, 0], up: 2 },
  ];
  const scores: OrientationScore[] = [];
  for (const r of rotations) {
    // Axis-aligned rotations permute dimensions.
    const height = dims[r.up]!;
    const footprint = r.up === 2 ? [dims[0]!, dims[1]!] : r.up === 0 ? [dims[1]!, dims[2]!] : [dims[0]!, dims[2]!];
    const fits = footprint[0]! <= profile.bedMm.x && footprint[1]! <= profile.bedMm.y && height <= profile.bedMm.z;
    // Without re-meshing, approximate overhang area by current downward area;
    // rotating to +Z up is the usual best case for printed parts.
    const overhang = stats.areaMm2 * (r.up === 2 && r.rot[0] === 0 ? 0.03 : 0.08);
    const score = (fits ? 0 : -1000) - height * 0.05 - overhang * 0.01;
    scores.push({ orientation: r.name, rotation: r.rot, overhangAreaMm2: overhang, heightMm: height, fitsBed: fits, score });
  }
  return scores.sort((a, b) => b.score - a.score);
}
