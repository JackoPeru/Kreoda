import type { MeshData } from "../core/flatbuffers.js";
import { drawText, encodePng } from "./png.js";

export type Vec3 = [number, number, number];

export interface RenderBody {
  id: string;
  name: string;
  mesh: MeshData;
  color: [number, number, number];
  visible: boolean;
  exploded?: Vec3;
  triangleColors?: Uint8Array | null;
}

export interface CameraSpec {
  view: "iso" | "front" | "back" | "left" | "right" | "top" | "bottom" | "custom";
  direction?: Vec3;
  up?: Vec3;
  zoom?: number;
}

export interface RenderOptions {
  width?: number;
  height?: number;
  background?: [number, number, number];
  mode?: "shaded" | "wireframe" | "xray";
  showEdges?: boolean;
  section?: { axis: "x" | "y" | "z"; offsetMm: number; flip?: boolean };
  label?: string;
  transparentBackground?: boolean;
  highlight?: string[];
  highlightColor?: [number, number, number];
  hideBodyIds?: string[];
  supersample?: 1 | 2;
}

interface ViewFrame {
  eye: Vec3;
  right: Vec3;
  up: Vec3;
  forward: Vec3;
  center: Vec3;
  scale: number;
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vec3): Vec3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

const VIEW_DIRECTIONS: Record<string, { dir: Vec3; up: Vec3 }> = {
  iso: { dir: [1, -1, 0.9], up: [0, 0, 1] },
  front: { dir: [0, -1, 0], up: [0, 0, 1] },
  back: { dir: [0, 1, 0], up: [0, 0, 1] },
  left: { dir: [-1, 0, 0], up: [0, 0, 1] },
  right: { dir: [1, 0, 0], up: [0, 0, 1] },
  top: { dir: [0, 0, 1], up: [0, 1, 0] },
  bottom: { dir: [0, 0, -1], up: [0, 1, 0] },
};

export function modelBounds(bodies: RenderBody[]): { min: Vec3; max: Vec3; center: Vec3; radius: number } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const b of bodies) {
    if (!b.visible) continue;
    const bb = b.mesh.bboxMm;
    for (let i = 0; i < 3; i++) {
      const lo = bb[i]! + (b.exploded?.[i] ?? 0);
      const hi = bb[i + 3]! + (b.exploded?.[i] ?? 0);
      min[i] = Math.min(min[i]!, lo);
      max[i] = Math.max(max[i]!, hi);
    }
  }
  if (!Number.isFinite(min[0]!)) {
    min.splice(0, 3, -10, -10, -10);
    max.splice(0, 3, 10, 10, 10);
  }
  const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const radius = Math.max(1, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
  return { min, max, center, radius };
}

function makeFrame(view: string, bounds: ReturnType<typeof modelBounds>, width: number, height: number, zoom = 1, custom?: { dir?: Vec3; up?: Vec3 }): ViewFrame {
  const spec = custom?.dir
    ? { dir: custom.dir, up: custom.up ?? [0, 0, 1] as Vec3 }
    : VIEW_DIRECTIONS[view] ?? VIEW_DIRECTIONS["iso"]!;
  const forward = norm(mul(spec.dir, -1));
  let up = norm(spec.up);
  if (Math.abs(dot(forward, up)) > 0.999) up = [0, 1, 0];
  const right = norm(cross(forward, up));
  up = norm(cross(right, forward));
  const distance = bounds.radius * 4;
  const eye = add(bounds.center, mul(forward, -distance));
  const scale = (Math.min(width, height) * 0.44 * zoom) / bounds.radius;
  return { eye, right, up, forward, center: bounds.center, scale };
}

function project(p: Vec3, frame: ViewFrame, width: number, height: number): { x: number; y: number; z: number } {
  const d = sub(p, frame.eye);
  return {
    x: width / 2 + dot(d, frame.right) * frame.scale,
    y: height / 2 - dot(d, frame.up) * frame.scale,
    z: dot(d, frame.forward),
  };
}

interface ClipTri {
  a: Vec3;
  b: Vec3;
  c: Vec3;
  body: RenderBody;
  tri: number;
}

function clipTriangle(tri: ClipTri, axis: 0 | 1 | 2, offset: number, keepBelow: boolean): ClipTri[] {
  const dist = (p: Vec3): number => (keepBelow ? p[axis] - offset : offset - p[axis]);
  const inside = (p: Vec3): boolean => dist(p) <= 0;
  const pts: Vec3[] = [tri.a, tri.b, tri.c];
  const out: Vec3[] = [];
  for (let i = 0; i < 3; i++) {
    const cur = pts[i]!;
    const next = pts[(i + 1) % 3]!;
    const dc = dist(cur);
    const dn = dist(next);
    if (dc <= 0) out.push(cur);
    if ((dc < 0 && dn > 0) || (dc > 0 && dn < 0)) {
      const t = dc / (dc - dn);
      out.push([cur[0] + (next[0] - cur[0]) * t, cur[1] + (next[1] - cur[1]) * t, cur[2] + (next[2] - cur[2]) * t]);
    }
  }
  const result: ClipTri[] = [];
  for (let i = 1; i + 1 < out.length; i++) result.push({ ...tri, a: out[0]!, b: out[i]!, c: out[i + 1]! });
  return result;
}

function shade(base: [number, number, number], normal: Vec3, viewDir: Vec3, xray: boolean): [number, number, number, number] {
  const n = norm(normal);
  const key = Math.abs(dot(n, norm([0.45, -0.6, 0.75])));
  const fill = Math.abs(dot(n, norm([-0.5, 0.4, 0.2])));
  const rim = Math.pow(1 - Math.abs(dot(n, viewDir)), 2) * 0.15;
  const light = 0.38 + 0.5 * key + 0.18 * fill + rim;
  return [
    Math.min(255, Math.round(base[0] * light)),
    Math.min(255, Math.round(base[1] * light)),
    Math.min(255, Math.round(base[2] * light)),
    xray ? 90 : 255,
  ];
}

function rasterTriangle(
  rgba: Uint8Array,
  width: number,
  height: number,
  zbuf: Float32Array,
  p0: { x: number; y: number; z: number },
  p1: { x: number; y: number; z: number },
  p2: { x: number; y: number; z: number },
  color: [number, number, number, number],
  writeColor = true,
): void {
  const minX = Math.max(0, Math.floor(Math.min(p0.x, p1.x, p2.x)));
  const maxX = Math.min(width - 1, Math.ceil(Math.max(p0.x, p1.x, p2.x)));
  const minY = Math.max(0, Math.floor(Math.min(p0.y, p1.y, p2.y)));
  const maxY = Math.min(height - 1, Math.ceil(Math.max(p0.y, p1.y, p2.y)));
  const area = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
  if (Math.abs(area) < 1e-9) return;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const w0 = ((p1.x - p0.x) * (py - p0.y) - (p1.y - p0.y) * (px - p0.x)) / area;
      const w1 = ((px - p0.x) * (p2.y - p0.y) - (py - p0.y) * (p2.x - p0.x)) / area;
      const w2 = 1 - w0 - w1;
      if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
      const z = p0.z * w2 + p1.z * w1 + p2.z * w0;
      const i = y * width + x;
      if (z > zbuf[i]! + 1e-6) continue;
      zbuf[i] = z;
      if (!writeColor) continue;
      const o = i * 4;
      if (color[3] < 255) {
        const a = color[3] / 255;
        rgba[o] = Math.round(rgba[o]! * (1 - a) + color[0] * a);
        rgba[o + 1] = Math.round(rgba[o + 1]! * (1 - a) + color[1] * a);
        rgba[o + 2] = Math.round(rgba[o + 2]! * (1 - a) + color[2] * a);
        rgba[o + 3] = 255;
      } else {
        rgba[o] = color[0];
        rgba[o + 1] = color[1];
        rgba[o + 2] = color[2];
        rgba[o + 3] = 255;
      }
    }
  }
}

function rasterLine(
  rgba: Uint8Array,
  width: number,
  height: number,
  zbuf: Float32Array,
  a: { x: number; y: number; z: number },
  b: { x: number; y: number; z: number },
  color: [number, number, number, number],
  depthTest = true,
): void {
  const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y)));
  // Edge vertices lie exactly on the surface; a small depth bias absorbs
  // pixel-center sampling without revealing edges behind thick geometry.
  const tol = 0.5;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(a.x + (b.x - a.x) * t);
    const y = Math.round(a.y + (b.y - a.y) * t);
    const z = a.z + (b.z - a.z) * t;
    if (x < 0 || y < 0 || x >= width || y >= height) continue;
    const idx = y * width + x;
    if (depthTest && z > zbuf[idx]! + tol) continue;
    for (let dy = 0; dy <= 1; dy++) {
      for (let dx = 0; dx <= 1; dx++) {
        const px = x + dx;
        const py = y + dy;
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        const o = (py * width + px) * 4;
        rgba[o] = color[0];
        rgba[o + 1] = color[1];
        rgba[o + 2] = color[2];
        rgba[o + 3] = 255;
      }
    }
  }
}

/** Iterate B-Rep edge polylines. edgeVertices is a concatenation of vertex
 * runs; each EdgeRange names one run. Connecting across run boundaries
 * creates spurious long diagonals (a real observed rendering defect). */
export function forEachEdgeSegment(mesh: MeshData, cb: (a: Vec3, b: Vec3) => void): void {
  if (mesh.edges.length === 0) {
    for (let i = 0; i + 5 < mesh.edgeVertices.length; i += 6) {
      cb(
        [mesh.edgeVertices[i]!, mesh.edgeVertices[i + 1]!, mesh.edgeVertices[i + 2]!],
        [mesh.edgeVertices[i + 3]!, mesh.edgeVertices[i + 4]!, mesh.edgeVertices[i + 5]!],
      );
    }
    return;
  }
  for (const range of mesh.edges) {
    const start = range.vertexStart;
    for (let i = 0; i + 1 < range.vertexCount; i++) {
      const a = (start + i) * 3;
      const b = (start + i + 1) * 3;
      if (b + 2 >= mesh.edgeVertices.length) break;
      cb(
        [mesh.edgeVertices[a]!, mesh.edgeVertices[a + 1]!, mesh.edgeVertices[a + 2]!],
        [mesh.edgeVertices[b]!, mesh.edgeVertices[b + 1]!, mesh.edgeVertices[b + 2]!],
      );
    }
  }
}

export interface RasterResult {
  rgba: Uint8Array;
  zbuf: Float32Array;
  width: number;
  height: number;
  frame: ViewFrame;
  bounds: ReturnType<typeof modelBounds>;
}

export function rasterize(bodies: RenderBody[], camera: CameraSpec, options: RenderOptions = {}): RasterResult {
  const ss = options.supersample ?? 1;
  const width = (options.width ?? 900) * ss;
  const height = (options.height ?? 700) * ss;
  const bounds = modelBounds(bodies);
  const frame = makeFrame(camera.view ?? "iso", bounds, width, height, camera.zoom ?? 1, { dir: camera.direction, up: camera.up });
  const rgba = new Uint8Array(width * height * 4);
  const bg = options.transparentBackground ? [255, 255, 255, 0] : [...(options.background ?? [246, 248, 250]), 255];
  for (let i = 0; i < width * height; i++) rgba.set(bg, i * 4);
  const zbuf = new Float32Array(width * height).fill(Infinity);
  const wire = options.mode === "wireframe";
  const xray = options.mode === "xray";
  const highlight = new Set(options.highlight ?? []);

  const triangles: ClipTri[] = [];
  for (const body of bodies) {
    if (!body.visible || (options.hideBodyIds ?? []).includes(body.id)) continue;
    const m = body.mesh;
    for (let t = 0; t < m.indices.length / 3; t++) {
      const ia = m.indices[t * 3]!;
      const ib = m.indices[t * 3 + 1]!;
      const ic = m.indices[t * 3 + 2]!;
      const off = body.exploded ?? [0, 0, 0];
      const a: Vec3 = [m.positions[ia * 3]! + off[0], m.positions[ia * 3 + 1]! + off[1], m.positions[ia * 3 + 2]! + off[2]];
      const b: Vec3 = [m.positions[ib * 3]! + off[0], m.positions[ib * 3 + 1]! + off[1], m.positions[ib * 3 + 2]! + off[2]];
      const c: Vec3 = [m.positions[ic * 3]! + off[0], m.positions[ic * 3 + 1]! + off[1], m.positions[ic * 3 + 2]! + off[2]];
      if (options.section) {
        const axis = options.section.axis === "x" ? 0 : options.section.axis === "y" ? 1 : 2;
        for (const clipped of clipTriangle({ a, b, c, body, tri: t }, axis, options.section.offsetMm, options.section.flip !== true)) triangles.push(clipped);
      } else {
        triangles.push({ a, b, c, body, tri: t });
      }
    }
  }

  // Painter-independent z-buffer fill, then edges on top with depth test.
  for (const tri of triangles) {
    const p0 = project(tri.a, frame, width, height);
    const p1 = project(tri.b, frame, width, height);
    const p2 = project(tri.c, frame, width, height);
    const normal = norm(cross(sub(tri.b, tri.a), sub(tri.c, tri.a)));
    if (!wire) {
      let base = tri.body.color;
      const alpha = xray ? 90 : 255;
      const face = tri.body.mesh.faces.find((f) => tri.tri >= f.triangleStart && tri.tri < f.triangleStart + f.triangleCount);
      if (face && highlight.has(face.persistentFaceId)) base = options.highlightColor ?? [239, 68, 68];
      if (tri.body.triangleColors) {
        const c = tri.body.triangleColors[tri.tri];
        if (c !== undefined) {
          const palette: [number, number, number][] = [[34, 197, 94], [250, 204, 21], [239, 68, 68], [59, 130, 246]];
          base = palette[Math.min(3, c)] ?? base;
        }
      }
      const color = shade(base, normal, frame.forward, xray);
      color[3] = alpha;
      rasterTriangle(rgba, width, height, zbuf, p0, p1, p2, color);
    } else {
      rasterTriangle(rgba, width, height, zbuf, p0, p1, p2, [0, 0, 0, 0], false);
    }
  }

  if (options.showEdges !== false || wire) {
    const edgeColor: [number, number, number, number] = wire ? [30, 41, 59, 255] : [30, 41, 59, 210];
    for (const body of bodies) {
      if (!body.visible || (options.hideBodyIds ?? []).includes(body.id)) continue;
      const off = body.exploded ?? [0, 0, 0];
      forEachEdgeSegment(body.mesh, (rawA, rawB) => {
        const a: Vec3 = [rawA[0] + off[0], rawA[1] + off[1], rawA[2] + off[2]];
        const b: Vec3 = [rawB[0] + off[0], rawB[1] + off[1], rawB[2] + off[2]];
        if (!Number.isFinite(a[0]) || !Number.isFinite(b[0])) return;
        rasterLine(rgba, width, height, zbuf, project(a, frame, width, height), project(b, frame, width, height), edgeColor, true);
      });
    }
  }

  if (options.label) {
    drawText(rgba, width, height, 16 * ss, 16 * ss, options.label, [71, 85, 105, 255], ss + 1);
  }
  if (ss === 2) {
    return { rgba: downsample(rgba, width, height), zbuf, width: width / 2, height: height / 2, frame, bounds };
  }
  return { rgba, zbuf, width, height, frame, bounds };
}

function downsample(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array((width / 2) * (height / 2) * 4);
  for (let y = 0; y < height / 2; y++) {
    for (let x = 0; x < width / 2; x++) {
      const sums = [0, 0, 0, 0];
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const i = ((y * 2 + dy) * width + (x * 2 + dx)) * 4;
          for (let k = 0; k < 4; k++) sums[k] = sums[k]! + rgba[i + k]!;
        }
      }
      const o = (y * (width / 2) + x) * 4;
      for (let k = 0; k < 4; k++) out[o + k] = Math.round(sums[k]! / 4);
    }
  }
  return out;
}

export function renderPng(bodies: RenderBody[], camera: CameraSpec, options: RenderOptions = {}): Buffer {
  const r = rasterize(bodies, camera, options);
  return encodePng(r.width, r.height, r.rgba);
}

/** Composite four orthographic views plus an isometric view in one raster. */
export function renderFourView(bodies: RenderBody[], options: RenderOptions = {}): Buffer {
  const width = options.width ?? 1200;
  const height = options.height ?? 900;
  const views: { view: CameraSpec["view"]; label: string }[] = [
    { view: "iso", label: "ISO" },
    { view: "front", label: "FRONT" },
    { view: "right", label: "RIGHT" },
    { view: "top", label: "TOP" },
  ];
  const cellW = Math.floor(width / 2);
  const cellH = Math.floor(height / 2);
  const out = new Uint8Array(width * height * 4);
  const bg = options.transparentBackground ? [255, 255, 255, 0] : [...(options.background ?? [246, 248, 250]), 255];
  for (let i = 0; i < width * height; i++) out.set(bg, i * 4);
  views.forEach((v, index) => {
    const r = rasterize(bodies, { view: v.view }, { ...options, width: cellW, height: cellH, label: v.label, supersample: 1 });
    const ox = (index % 2) * cellW;
    const oy = Math.floor(index / 2) * cellH;
    for (let y = 0; y < cellH; y++) {
      const src = y * cellW * 4;
      out.set(r.rgba.subarray(src, src + cellW * 4), ((oy + y) * width + ox) * 4);
    }
  });
  // Separators.
  for (let x = 0; x < width; x++) {
    for (const y of [cellH, height - 1]) {
      const i = (y * width + x) * 4;
      out[i] = 203; out[i + 1] = 213; out[i + 2] = 225; out[i + 3] = 255;
    }
  }
  for (let y = 0; y < height; y++) {
    for (const x of [cellW, width - 1]) {
      const i = (y * width + x) * 4;
      out[i] = 203; out[i + 1] = 213; out[i + 2] = 225; out[i + 3] = 255;
    }
  }
  return encodePng(width, height, out);
}

/** Approximate hidden-line removal: fill a depth buffer, then keep only edge
 * samples that are not behind a surface. This is a raster HLR, not an exact
 * analytic visibility computation; it is deterministic and adequate for
 * agent inspection and wireframe blueprints. */
export function hiddenLineEdges(
  bodies: RenderBody[],
  view: CameraSpec["view"],
  width: number,
  height: number,
): { lines: [number, number, number, number][]; bounds: ReturnType<typeof modelBounds> } {
  const depth = rasterize(bodies, { view }, { width, height, mode: "shaded", showEdges: false, supersample: 1 });
  const lines: [number, number, number, number][] = [];
  const tol = 0.5;
  for (const body of bodies) {
    if (!body.visible) continue;
    forEachEdgeSegment(body.mesh, (a, b) => {
      if (!Number.isFinite(a[0]) || !Number.isFinite(b[0])) return;
      const pa = project(a, depth.frame, width, height);
      const pb = project(b, depth.frame, width, height);
      const steps = Math.max(2, Math.ceil(Math.hypot(pb.x - pa.x, pb.y - pa.y) / 4));
      let runStart: [number, number] | null = null;
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const x = pa.x + (pb.x - pa.x) * t;
        const y = pa.y + (pb.y - pa.y) * t;
        const z = pa.z + (pb.z - pa.z) * t;
        const xi = Math.round(x);
        const yi = Math.round(y);
        const visible =
          xi >= 0 && yi >= 0 && xi < width && yi < height
            ? z <= depth.zbuf[yi * width + xi]! + tol
            : false;
        if (visible) {
          if (!runStart) runStart = [x, y];
          if (s === steps && runStart) {
            lines.push([runStart[0], runStart[1], x, y]);
            runStart = null;
          }
        } else if (runStart) {
          lines.push([runStart[0], runStart[1], x, y]);
          runStart = null;
        }
      }
    });
  }
  return { lines, bounds: depth.bounds };
}

export function projectedEdgeLines(bodies: RenderBody[], view: CameraSpec["view"], width: number, height: number): { lines: [number, number, number, number][]; bounds: ReturnType<typeof modelBounds> } {
  const bounds = modelBounds(bodies);
  const frame = makeFrame(view, bounds, width, height);
  const lines: [number, number, number, number][] = [];
  for (const body of bodies) {
    if (!body.visible) continue;
    forEachEdgeSegment(body.mesh, (a, b) => {
      if (!Number.isFinite(a[0]) || !Number.isFinite(b[0])) return;
      const pa = project(a, frame, width, height);
      const pb = project(b, frame, width, height);
      lines.push([pa.x, pa.y, pb.x, pb.y]);
    });
  }
  return { lines, bounds };
}
