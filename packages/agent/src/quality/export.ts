import { readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { inflateRawSync } from "node:zlib";
import { resolveWorkspacePath } from "../api/workspace-path.js";
import type { CoreSession } from "../core/session.js";
import { CoreSession as Session } from "../core/session.js";
import { loadRenderBodies } from "../render/service.js";
import { meshStats } from "./print.js";

export interface ExportCheck {
  code: string;
  ok: boolean;
  detail: string;
  measured?: unknown;
  expected?: unknown;
}

export interface ExportVerification {
  ok: boolean;
  path: string;
  format: string;
  bytes: number;
  checks: ExportCheck[];
  measurements?: {
    bboxMm?: number[];
    volumeMm3?: number;
    triangles?: number;
    solids?: number;
    units?: string;
    analyticSurfaces?: string[];
    manifold?: boolean;
  };
}

interface ZipEntry { name: string; data: Buffer }

export async function verifyExport(
  session: CoreSession,
  path: string,
  coreBinary: string,
  format: string,
  tolerance = { bboxMm: 0.5, volumePct: 0.01 },
): Promise<ExportVerification> {
  const checks: ExportCheck[] = [];
  const s = await stat(path).catch(() => null);
  checks.push({ code: "EXPORT_FILE_EXISTS", ok: Boolean(s && s.isFile() && s.size > 0), detail: s ? `${s.size} bytes` : "missing or empty" });
  if (!s) return { ok: false, path, format, bytes: 0, checks };
  const bytes = await readFile(path);
  const expectedBodies = await loadRenderBodies(session);
  const expected = expectedModelMetrics(expectedBodies);
  let measurements: ExportVerification["measurements"] = {};
  const ext = format.toLowerCase();
  let gltfBuffer: Buffer | undefined;
  let gltfBufferVerified = true;
  if (ext === "gltf") {
    try {
      gltfBuffer = await loadJsonGltfBuffer(bytes, path);
    } catch (error) {
      gltfBufferVerified = false;
      checks.push({ code: "GLTF_BUFFER", ok: false, detail: (error as Error).message });
    }
  }
  try {
    if (ext === "stl") {
      const m = parseStl(bytes);
      measurements = { bboxMm: m.bbox, volumeMm3: m.volume, triangles: m.triangles, units: "mm (STL has no unit field)", manifold: m.manifold };
      checks.push({ code: "STL_TRIANGLES", ok: m.triangles > 0, detail: `${m.triangles} triangles` });
      checks.push({ code: "STL_MANIFOLD", ok: m.manifold, detail: m.manifold ? "closed manifold by edge parity" : "boundary/non-manifold edges found" });
      compare(checks, "STL_BBOX", m.bbox, expected.bbox, tolerance.bboxMm);
      compareVolume(checks, "STL_VOLUME", m.volume, expected.volume, tolerance.volumePct);
    } else if (ext === "obj") {
      const m = parseObj(bytes.toString("utf8"));
      measurements = { bboxMm: m.bbox, volumeMm3: m.volume, triangles: m.triangles, units: "mm (Kreoda OBJ convention)", manifold: m.manifold };
      compare(checks, "OBJ_BBOX", m.bbox, expected.bbox, tolerance.bboxMm);
      compareVolume(checks, "OBJ_VOLUME", m.volume, expected.volume, tolerance.volumePct);
      checks.push({ code: "OBJ_MANIFOLD", ok: m.manifold, detail: m.manifold ? "closed manifold" : "boundary edges found" });
    } else if (ext === "3mf") {
      const entries = unzip(bytes);
      const model = entries.find((e) => e.name.toLowerCase().endsWith(".model"));
      if (!model) throw new Error("3MF has no 3dmodel.model part");
      const xml = model.data.toString("utf8");
      const unit = /unit\s*=\s*"([^"]+)"/i.exec(xml)?.[1] ?? "millimeter";
      const m = parse3mfXml(xml, unit);
      measurements = { bboxMm: m.bbox, volumeMm3: m.volume, triangles: m.triangles, units: unit, manifold: m.manifold, solids: m.objects };
      checks.push({ code: "3MF_MODEL_PART", ok: true, detail: model.name });
      checks.push({ code: "3MF_UNITS", ok: /millimeter/i.test(unit), detail: unit });
      checks.push({ code: "3MF_MANIFOLD", ok: m.manifold, detail: m.manifold ? "closed manifold" : "boundary/non-manifold edges found" });
      compare(checks, "3MF_BBOX", m.bbox, expected.bbox, tolerance.bboxMm);
      compareVolume(checks, "3MF_VOLUME", m.volume, expected.volume, tolerance.volumePct);
    } else if (ext === "step" || ext === "stp") {
      const text = bytes.toString("utf8");
      const units = /SI_UNIT\s*\(\s*\.MILLI\.\s*,\s*\.METRE\.\s*\)/i.test(text) ? "mm" : /SI_UNIT\s*\([^)]*\.METRE\./i.test(text) ? "m" : "unknown";
      const solids = (text.match(/MANIFOLD_SOLID_BREP/g) ?? []).length;
      const surfaces = [...new Set([...text.matchAll(/\b(PLANE|CYLINDRICAL_SURFACE|TOROIDAL_SURFACE|CONICAL_SURFACE|B_SPLINE_SURFACE_WITH_KNOTS)\b/g)].map((m) => m[1]!))];
      measurements = { units, solids, analyticSurfaces: surfaces };
      checks.push({ code: "STEP_SCHEMA", ok: /FILE_SCHEMA/i.test(text) && /AUTOMOTIVE_DESIGN|AP214|AP203/i.test(text), detail: "ISO 10303 schema" });
      checks.push({ code: "STEP_UNITS_MM", ok: units === "mm", detail: units });
      checks.push({ code: "STEP_SOLIDS", ok: solids > 0, detail: `${solids} manifold solid B-Rep(s)` });
      checks.push({ code: "STEP_ANALYTIC_SURFACES", ok: surfaces.includes("CYLINDRICAL_SURFACE") || surfaces.includes("PLANE"), detail: surfaces.join(", ") });
    } else if (ext === "glb" || ext === "gltf") {
      if (ext === "glb" || gltfBufferVerified) {
        const m = parseGltf(bytes, ext === "glb", gltfBuffer);
        measurements = { bboxMm: m.bbox, volumeMm3: m.volume, triangles: m.triangles, units: "m (scaled to mm)", manifold: m.manifold };
        checks.push({ code: "GLTF_TRIANGLES", ok: m.triangles > 0, detail: `${m.triangles} triangles` });
        compare(checks, "GLTF_BBOX", m.bbox, expected.bbox, tolerance.bboxMm);
        compareVolume(checks, "GLTF_VOLUME", m.volume, expected.volume, tolerance.volumePct);
        checks.push({ code: "GLTF_MANIFOLD", ok: m.manifold, detail: m.manifold ? "closed manifold" : "boundary edges found" });
      }
    } else if (ext === "icad") {
      const text = bytes.toString("latin1");
      checks.push({ code: "ICAD_MANIFEST", ok: text.includes("kreoda-project"), detail: "native parametric container" });
    }
  } catch (error) {
    checks.push({ code: "EXPORT_PARSE", ok: false, detail: (error as Error).message });
  }

  // Independent round-trip through a fresh core process. This reads the
  // exported file back into a separate authoritative document.
  if (["stl", "3mf", "step", "stp", "obj", "gltf", "glb", "icad"].includes(ext) && gltfBufferVerified) {
    let reopen: Session | null = null;
    try {
      reopen = new Session(coreBinary, "verify");
      const snap = await reopen.start(path);
      const tips = snap.features.filter((f) => f.bodyTip);
      let volume = 0;
      for (const tip of tips) {
        try {
          const v = await reopen.query<{ volumeMm3: number }>("measureVolume", { featureId: tip.featureId });
          volume += v.volumeMm3;
        } catch {
          /* surfaces */
        }
      }
      let bbox: number[] | undefined;
      try {
        const b = await reopen.query<{ bboxMm: number[] }>("getBoundingBox", {});
        bbox = b.bboxMm;
      } catch {
        bbox = undefined;
      }
      measurements = { ...measurements, ...(bbox ? { bboxMm: bbox } : {}), ...(volume > 0 ? { volumeMm3: volume } : {}) };
      checks.push({ code: "ROUNDTRIP_IMPORT", ok: tips.length > 0, detail: `${tips.length} body/bodies re-imported` });
      if (bbox) compare(checks, "ROUNDTRIP_BBOX", bbox, expected.bbox, tolerance.bboxMm);
      if (volume > 0) compareVolume(checks, "ROUNDTRIP_VOLUME", volume, expected.volume, tolerance.volumePct);
    } catch (error) {
      checks.push({ code: "ROUNDTRIP_IMPORT", ok: false, detail: (error as Error).message });
    } finally {
      await reopen?.close();
    }
  }
  return {
    ok: checks.every((c) => c.ok),
    path,
    format: ext,
    bytes: s.size,
    checks,
    measurements,
  };
}

function expectedModelMetrics(bodies: Awaited<ReturnType<typeof loadRenderBodies>>): { bbox: number[]; volume: number } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let volume = 0;
  for (const b of bodies) {
    const m = meshStats(b.mesh);
    volume += m.volumeMm3;
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, m.bboxMm[i]!);
      max[i] = Math.max(max[i]!, m.bboxMm[i + 3]!);
    }
  }
  return { bbox: [min[0]!, min[1]!, min[2]!, max[0]!, max[1]!, max[2]!], volume };
}

function compare(checks: ExportCheck[], code: string, actual: number[] | undefined, expected: number[], tol: number): void {
  if (!actual || actual.length !== 6) {
    checks.push({ code, ok: false, detail: "no bbox measured" });
    return;
  }
  const diff = Math.max(...actual.map((v, i) => Math.abs(v - expected[i]!)));
  checks.push({ code, ok: diff <= tol, detail: `max bbox difference ${diff.toFixed(4)} mm (tol ${tol})`, measured: actual, expected });
}

function compareVolume(checks: ExportCheck[], code: string, actual: number, expected: number, pct: number): void {
  if (!Number.isFinite(actual) || expected <= 0) {
    checks.push({ code, ok: false, detail: "no volume measured" });
    return;
  }
  const diff = Math.abs(actual - expected) / expected;
  checks.push({ code, ok: diff <= pct, detail: `volume difference ${(diff * 100).toFixed(3)}% (tol ${(pct * 100).toFixed(2)}%)`, measured: actual, expected });
}

interface ParsedMesh {
  bbox: number[];
  volume: number;
  triangles: number;
  manifold: boolean;
}

async function loadJsonGltfBuffer(buf: Buffer, path: string): Promise<Buffer> {
  const json = JSON.parse(buf.toString("utf8"));
  if (!Array.isArray(json?.buffers) || json.buffers.length === 0) throw new Error("glTF JSON has no buffers");
  const documentDir = resolveWorkspacePath(dirname(path), ".");
  let first: Buffer | undefined;

  for (const [index, entry] of json.buffers.entries()) {
    if (!entry || typeof entry !== "object") throw new Error(`glTF buffer ${index} is invalid`);
    const uri = entry.uri;
    if (typeof uri !== "string" || uri.length === 0) throw new Error(`glTF buffer ${index} has no URI`);
    const name = uri.startsWith("data:") ? `embedded buffer ${index}` : `buffer '${uri}'`;
    let data: Buffer;
    if (uri.startsWith("data:")) {
      const comma = uri.indexOf(",");
      if (comma < 0 || !uri.slice(0, comma).endsWith(";base64")) throw new Error("glTF embedded buffer is not valid base64 data URI");
      data = Buffer.from(uri.slice(comma + 1), "base64");
    } else {
      if (/[\\/:?#%\u0000-\u001f]/.test(uri) || uri === "." || uri === "..") {
        throw new Error(`glTF ${name} must be a sibling file`);
      }
      const bufferPath = resolveWorkspacePath(documentDir, uri);
      if (dirname(bufferPath) !== documentDir) throw new Error(`glTF ${name} must be a sibling file`);
      const info = await stat(bufferPath).catch(() => null);
      if (!info?.isFile()) throw new Error(`glTF ${name} is missing or not a regular file`);
      if (info.size === 0) throw new Error(`glTF ${name} is empty`);
      try {
        data = await readFile(bufferPath);
      } catch {
        throw new Error(`glTF ${name} could not be read`);
      }
    }

    if (data.length === 0) throw new Error(`glTF ${name} is empty`);
    if (!Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0) {
      throw new Error(`glTF ${name} has invalid byteLength`);
    }
    if (data.length < entry.byteLength) {
      throw new Error(`glTF ${name} is shorter than declared byteLength (${data.length}/${entry.byteLength})`);
    }
    first ??= data;
  }
  return first!;
}

function meshFromTriangles(verts: number[][], tris: number[][]): ParsedMesh {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const q = (v: number) => (Math.round(v * 1e5) / 1e5).toFixed(5);
  const edges = new Map<string, { tri: number; forward: boolean }[]>();
  for (let t = 0; t < tris.length; t++) {
    const tri = tris[t]!;
    const a = tri[0]!, b = tri[1]!, c = tri[2]!;
    for (const p of [verts[a], verts[b], verts[c]]) {
      if (!p) continue;
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k]!, p[k]!);
        max[k] = Math.max(max[k]!, p[k]!);
      }
    }
    for (const [i, j] of [[a, b], [b, c], [c, a]] as [number, number][]) {
      const x = `${q(verts[i]![0]!)},${q(verts[i]![1]!)},${q(verts[i]![2]!)}`;
      const y = `${q(verts[j]![0]!)},${q(verts[j]![1]!)},${q(verts[j]![2]!)}`;
      if (x === y) continue; // zero-length pole seam, not a topological edge
      const key = x < y ? `${x}|${y}` : `${y}|${x}`;
      if (!edges.has(key)) edges.set(key, []);
      // Direction is geometric, not index-based: face seams may duplicate
      // vertices with different indices at the same position.
      edges.get(key)!.push({ tri: t, forward: x < y });
    }
  }
  const adjacent: { tri: number; parity: number }[][] = tris.map(() => []);
  let manifold = true;
  for (const list of edges.values()) {
    if (list.length !== 2) {
      if (list.length !== 2) manifold = false;
      continue;
    }
    const [e0, e1] = list;
    // If both triangles traverse the shared edge in the same geometric
    // direction, their winding is inconsistent and one must be flipped.
    const parity = e0!.forward === e1!.forward ? 1 : 0;
    adjacent[e0!.tri]!.push({ tri: e1!.tri, parity });
    adjacent[e1!.tri]!.push({ tri: e0!.tri, parity });
  }
  const flip = new Int8Array(tris.length).fill(-1);
  let totalVolume = 0;
  for (let start = 0; start < tris.length; start++) {
    if (flip[start] !== -1) continue;
    flip[start] = 0;
    const component: number[] = [];
    const stack = [start];
    while (stack.length) {
      const t = stack.pop()!;
      component.push(t);
      for (const n of adjacent[t] ?? []) {
        const want = flip[t]! ^ n.parity;
        if (flip[n.tri] === -1) {
          flip[n.tri] = want;
          stack.push(n.tri);
        }
      }
    }
    let componentVolume = 0;
    for (const t of component) {
      const tri = tris[t]!;
      let [a, b, c] = tri as [number, number, number];
      if (flip[t] === 1) [b, c] = [c, b];
      const pa = verts[a]!, pb = verts[b]!, pc = verts[c]!;
      if (!pa || !pb || !pc) continue;
      componentVolume += (pa[0]! * (pb[1]! * pc[2]! - pb[2]! * pc[1]!) - pa[1]! * (pb[0]! * pc[2]! - pb[2]! * pc[0]!) + pa[2]! * (pb[0]! * pc[1]! - pb[1]! * pc[0]!)) / 6;
    }
    totalVolume += Math.abs(componentVolume);
  }
  return {
    bbox: [min[0]!, min[1]!, min[2]!, max[0]!, max[1]!, max[2]!],
    volume: totalVolume,
    triangles: tris.length,
    manifold,
  };
}

function parseStl(buf: Buffer): ParsedMesh {
  if (buf.length >= 84) {
    const count = buf.readUInt32LE(80);
    if (84 + count * 50 === buf.length) {
      const verts: number[][] = [];
      const tris: number[][] = [];
      for (let i = 0; i < count; i++) {
        const o = 84 + i * 50 + 12;
        const base = verts.length;
        for (let v = 0; v < 3; v++) {
          verts.push([buf.readFloatLE(o + v * 12), buf.readFloatLE(o + v * 12 + 4), buf.readFloatLE(o + v * 12 + 8)]);
        }
        tris.push([base, base + 1, base + 2]);
      }
      return meshFromTriangles(verts, tris);
    }
  }
  const text = buf.toString("utf8");
  const verts: number[][] = [];
  for (const m of text.matchAll(/vertex\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)/g)) {
    verts.push([Number(m[1]), Number(m[2]), Number(m[3])]);
  }
  const tris: number[][] = [];
  for (let i = 0; i + 2 < verts.length; i += 3) tris.push([i, i + 1, i + 2]);
  return meshFromTriangles(verts, tris);
}

function parseObj(text: string): ParsedMesh {
  const verts: number[][] = [];
  const tris: number[][] = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    // Kreoda OBJ is written Y-up in millimetres: (x, z, -y) -> model Z-up.
    if (parts[0] === "v") verts.push([Number(parts[1]), -Number(parts[3]), Number(parts[2])]);
    else if (parts[0] === "f") {
      const idx = parts.slice(1).map((p) => Number(p.split("/")[0]) - 1);
      for (let i = 1; i + 1 < idx.length; i++) tris.push([idx[0]!, idx[i]!, idx[i + 1]!]);
    }
  }
  return meshFromTriangles(verts, tris);
}

function parse3mfXml(xml: string, unit: string): ParsedMesh & { objects: number } {
  const scale = unit.toLowerCase().includes("meter") && !unit.toLowerCase().includes("milli") ? 1000
    : unit.toLowerCase().includes("centimeter") ? 10
    : unit.toLowerCase().includes("inch") ? 25.4
    : 1;
  const verts: number[][] = [];
  const tris: number[][] = [];
  let objects = 0;
  for (const mesh of xml.matchAll(/<mesh\b[\s\S]*?<\/mesh>/gi)) {
    objects++;
    const block = mesh[0];
    const base = verts.length;
    for (const v of block.matchAll(/<vertex\b[^>]*\bx\s*=\s*"([^"]+)"[^>]*\by\s*=\s*"([^"]+)"[^>]*\bz\s*=\s*"([^"]+)"/gi)) {
      verts.push([Number(v[1]) * scale, Number(v[2]) * scale, Number(v[3]) * scale]);
    }
    for (const t of block.matchAll(/<triangle\b[^>]*\bv1\s*=\s*"(\d+)"[^>]*\bv2\s*=\s*"(\d+)"[^>]*\bv3\s*=\s*"(\d+)"/gi)) {
      tris.push([base + Number(t[1]), base + Number(t[2]), base + Number(t[3])]);
    }
  }
  return { ...meshFromTriangles(verts, tris), objects };
}

function parseGltf(buf: Buffer, glb: boolean, externalBin?: Buffer): ParsedMesh {
  let json: any;
  let bin: Buffer | null = null;
  if (glb) {
    if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error("not a GLB container");
    let offset = 12;
    while (offset + 8 <= buf.length) {
      const len = buf.readUInt32LE(offset);
      const type = buf.readUInt32LE(offset + 4);
      const data = buf.subarray(offset + 8, offset + 8 + len);
      if (type === 0x4e4f534a) json = JSON.parse(data.toString("utf8"));
      else if (type === 0x004e4942) bin = Buffer.from(data);
      offset += 8 + len;
    }
  } else {
    json = JSON.parse(buf.toString("utf8"));
    if (externalBin) bin = externalBin;
    else if (json?.buffers?.[0]?.uri?.startsWith("data:")) {
      bin = Buffer.from(json.buffers[0].uri.split(",")[1] ?? "", "base64");
    }
  }
  if (!json) throw new Error("no glTF JSON");
  const verts: number[][] = [];
  const tris: number[][] = [];
  for (const mesh of json.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const posAcc = json.accessors?.[prim.attributes?.POSITION];
      if (!posAcc) continue;
      const view = json.bufferViews?.[posAcc.bufferView];
      if (!view || !bin) continue;
      const stride = view.byteStride ?? 12;
      const base = view.byteOffset ?? 0;
      const count = posAcc.count ?? 0;
      const offset = verts.length;
      for (let i = 0; i < count; i++) {
        const o = base + (posAcc.byteOffset ?? 0) + i * stride;
        // glTF is Y-up meters: (x,y,z) -> (x*1000, -z*1000, y*1000) (mm, Z-up)
        verts.push([bin.readFloatLE(o) * 1000, -bin.readFloatLE(o + 8) * 1000, bin.readFloatLE(o + 4) * 1000]);
      }
      const idxAcc = json.accessors?.[prim.indices];
      if (!idxAcc) continue;
      const iv = json.bufferViews?.[idxAcc.bufferView];
      if (!iv || !bin) continue;
      const io = (iv.byteOffset ?? 0) + (idxAcc.byteOffset ?? 0);
      const component = idxAcc.componentType;
      const size = component === 5125 ? 4 : 2;
      for (let i = 0; i + 2 < idxAcc.count; i += 3) {
        const read = (k: number) => (size === 4 ? bin!.readUInt32LE(io + k * 4) : bin!.readUInt16LE(io + k * 2));
        tris.push([offset + read(i), offset + read(i + 1), offset + read(i + 2)]);
      }
    }
  }
  return meshFromTriangles(verts, tris);
}

function unzip(buf: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a ZIP/3MF container");
  let count = buf.readUInt16LE(eocd + 10);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  // ZIP64: the classic EOCD carries 0xFFFFFFFF sentinels; the real values
  // live in the ZIP64 EOCD record pointed to by the locator just before it.
  if (cdOffset === 0xffffffff || count === 0xffff) {
    const locator = eocd - 20;
    if (locator >= 0 && buf.readUInt32LE(locator) === 0x07064b50) {
      const z64 = Number(buf.readBigUInt64LE(locator + 8));
      if (z64 + 56 <= buf.length && buf.readUInt32LE(z64) === 0x06064b50) {
        count = Number(buf.readBigUInt64LE(z64 + 32));
        cdOffset = Number(buf.readBigUInt64LE(z64 + 48));
      }
    }
  }
  if (cdOffset === 0xffffffff) throw new Error("ZIP64 central directory locator is missing");
  const out: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad ZIP central directory");
    const method = buf.readUInt16LE(p + 10);
    let compSize = buf.readUInt32LE(p + 20);
    let uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    // ZIP64 extra field: values appear in order for each sentinel field.
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || local === 0xffffffff) {
      let e = p + 46 + nameLen;
      const extraEnd = e + extraLen;
      while (e + 4 <= extraEnd) {
        const id = buf.readUInt16LE(e);
        const size = buf.readUInt16LE(e + 2);
        if (id === 0x0001) {
          let q = e + 4;
          if (uncompSize === 0xffffffff && q + 8 <= e + 4 + size) { uncompSize = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (compSize === 0xffffffff && q + 8 <= e + 4 + size) { compSize = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (local === 0xffffffff && q + 8 <= e + 4 + size) { local = Number(buf.readBigUInt64LE(q)); q += 8; }
          break;
        }
        e += 4 + size;
      }
    }
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error("bad ZIP local header");
    const lName = buf.readUInt16LE(local + 26);
    const lExtra = buf.readUInt16LE(local + 28);
    const dataStart = local + 30 + lName + lExtra;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    out.push({ name, data: method === 0 ? Buffer.from(raw) : inflateRawSync(raw) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
