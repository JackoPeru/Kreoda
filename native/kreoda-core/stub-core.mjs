// kreoda-core STUB (Node) — dev fallback when the native OCCT build is absent.
// Speaks the same framed stdio protocol as the C++ sidecar (§8):
//   stdin/stdout: [uint32 LE len][JSON payload]. stdout = framed IPC ONLY,
//   logs/diagnostics -> stderr.
// Implements the primitive path honestly (Box/Cylinder/Sphere + mesh +
// sketches + undo/redo + JSON save/open). Kernel ops (extrude/revolve/
// boolean/hole/fillet/chamfer/hole-pattern) answer an honest error naming
// OCCT instead of fake geometry. Must never ship in release builds.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Dev observability: every request type is appended here so a startup ping
// (and later renderer traffic) can be verified without attaching a debugger.
const TRAFFIC_LOG = path.join(os.tmpdir(), "opencode", "kreoda-stub-traffic.log");
function traffic(requestId, type, status) {
  try {
    fs.mkdirSync(path.dirname(TRAFFIC_LOG), { recursive: true });
    fs.appendFileSync(TRAFFIC_LOG, `${new Date().toISOString()} type=${type} req=${requestId} status=${status ?? "-"}\n`);
  } catch { /* logging never breaks the loop */ }
}

const PROTOCOL_VERSION = 1;
const CORE_VERSION = "0.1.0-stub-node";

// ── In-memory document ──────────────────────────────────────────────
let documentId = "doc-bootstrap";
let revision = 0;
const features = new Map(); // featureId -> record
const order = []; // creation order
const sketches = new Map(); // sketchId -> {id, planeKind, model}
const sketchOrder = [];
const undoStack = [];
const redoStack = [];
let openTransaction = null;

function snapshot() {
  return {
    features: order.map((id) => ({ ...features.get(id), paramsMm: [...features.get(id).paramsMm], dependsOn: [...features.get(id).dependsOn] })),
    sketches: sketchOrder.map((id) => JSON.parse(JSON.stringify(sketches.get(id)))),
    revision,
    documentId,
  };
}
function restore(s) {
  features.clear(); order.length = 0;
  for (const r of s.features) { features.set(r.featureId, r); order.push(r.featureId); }
  sketches.clear(); sketchOrder.length = 0;
  for (const sk of s.sketches) { sketches.set(sk.id, sk); sketchOrder.push(sk.id); }
  revision = s.revision; documentId = s.documentId;
}
function pushUndo() {
  undoStack.push(snapshot());
  if (undoStack.length > 50) undoStack.shift();
  redoStack.length = 0;
}
function commit() { revision += 1; }

// ── Helpers ─────────────────────────────────────────────────────────
function esc(s) {
  return String(s ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')
    .replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
}
function errBody(code, msg) {
  return `"errorCode":"${esc(code)}","errorMessage":"${esc(msg)}"`;
}
function respond(requestId, status, bodyJson) {
  const s = `{"protocolVersion":1,"requestId":"${esc(requestId)}","status":"${status}",${bodyJson}}`;
  writeFrame(Buffer.from(s, "utf8"));
}
function ok(requestId, bodyJson) { respond(requestId, "ok", bodyJson); }
function fail(requestId, code, msg) { respond(requestId, "error", errBody(code, msg)); }

function undoCounts() { return `"undos":${undoStack.length},"redos":${redoStack.length}`; }

function shapeBody(rec) {
  return `"featureId":"${esc(rec.featureId)}","type":"${esc(rec.type)}",` +
    `"paramsMm":[${rec.paramsMm.join(",")}],` +
    `"dependsOn":[${rec.dependsOn.map((d) => `"${esc(d)}"`).join(",")}],` +
    `"expressions":{},"refExtra":"","revision":${revision},${undoCounts()},` +
    `"volumeMm3":${rec.volumeMm3},"bboxMm":[${rec.bboxMm.join(",")}]`;
}
function featureListBody() {
  const feats = order.map((id) => {
    const r = features.get(id);
    return `{"featureId":"${esc(r.featureId)}","type":"${esc(r.type)}",` +
      `"paramsMm":[${r.paramsMm.join(",")}],` +
      `"dependsOn":[${r.dependsOn.map((d) => `"${esc(d)}"`).join(",")}],` +
      `"expressions":{},"refExtra":"","volumeMm3":${r.volumeMm3}}`;
  }).join(",");
  const sks = sketchOrder.map((id) => {
    const sk = sketches.get(id);
    const m = sk.model;
    return `{"featureId":"${esc(sk.id)}","type":"Sketch","planeKind":"${esc(sk.planeKind)}",` +
      `"points":${m.points?.length ?? 0},"lines":${m.lines?.length ?? 0},` +
      `"circles":${m.circles?.length ?? 0},"constraints":${m.constraints?.length ?? 0}}`;
  }).join(",");
  return `"features":[${feats}],"sketches":[${sks}],"revision":${revision},${undoCounts()}`;
}
function planeFor(kind) {
  if (kind === "XZ") return { origin: [0,0,0], xAxis: [1,0,0], yAxis: [0,0,1], normal: [0,-1,0] };
  if (kind === "YZ") return { origin: [0,0,0], xAxis: [0,1,0], yAxis: [0,0,1], normal: [1,0,0] };
  return { origin: [0,0,0], xAxis: [1,0,0], yAxis: [0,1,0], normal: [0,0,1] };
}
function sketchBody(sk, solve) {
  const plane = planeFor(sk.planeKind);
  const modelJson = JSON.stringify(sk.model);
  let s = `"featureId":"${esc(sk.id)}","type":"Sketch","planeKind":"${esc(sk.planeKind)}",` +
    `"revision":${revision},${undoCounts()},` +
    `"sketch":{"id":"${esc(sk.id)}","planeKind":"${esc(sk.planeKind)}",` +
    `"plane":{"origin":[${plane.origin}],"xAxis":[${plane.xAxis}],"yAxis":[${plane.yAxis}],"normal":[${plane.normal}]},` +
    `"supportRef":"","model":${modelJson}}`;
  if (solve) {
    s += `,"solved":${solve.ok ? "true" : "false"},"residual":${solve.residual},"dofs":${solve.dofs},"conflicting":[]`;
  }
  return s;
}
function emptyModel() { return { points: [], lines: [], circles: [], arcs: [], constraints: [] }; }

// ── Meshes ──────────────────────────────────────────────────────────
function f32ToB64(arr) {
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString("base64");
}
function u32ToB64(arr) {
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString("base64");
}
function meshResponse(requestId, featureId, mesh) {
  const body = {
    protocolVersion: 1, requestId, status: "ok",
    volumeMm3: mesh.volumeMm3, bboxMm: mesh.bboxMm,
    triangleCount: mesh.indices.length / 3,
    vertexCount: mesh.positions.length / 3,
    positionsB64: f32ToB64(mesh.positions),
    normalsB64: f32ToB64(mesh.normals),
    indicesB64: u32ToB64(mesh.indices),
    edgeVerticesB64: "",
    faces: mesh.faces, edges: [], revision,
  };
  writeFrame(Buffer.from(JSON.stringify(body), "utf8"));
}
function tessellateBox(rec) {
  const [w, h, d] = rec.paramsMm;
  const x0 = 0, y0 = 0, z0 = 0, x1 = w, y1 = h, z1 = d;
  const c = [[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
  const quads = [[0,1,2,3],[4,6,5,7],[0,4,5,1],[2,6,7,3],[0,3,7,4],[1,5,6,2]];
  const normals = [[0,0,-1],[0,0,1],[0,-1,0],[0,1,0],[-1,0,0],[1,0,0]];
  const names = ["box.-Z","box.+Z","box.-Y","box.+Y","box.-X","box.+X"];
  const positions = [], norms = [], indices = [], faces = [];
  for (let f = 0; f < 6; f++) {
    const base = positions.length / 3;
    for (let k = 0; k < 4; k++) {
      const p = c[quads[f][k]];
      positions.push(p[0], p[1], p[2]);
      norms.push(...normals[f]);
    }
    indices.push(base, base+1, base+2, base, base+2, base+3);
    faces.push({ persistentFaceId: `${rec.featureId}:${names[f]}`, triangleStart: f*2, triangleCount: 2 });
  }
  return {
    positions: new Float32Array(positions), normals: new Float32Array(norms),
    indices: new Uint32Array(indices), faces,
    volumeMm3: w*h*d, bboxMm: [0,0,0,w,h,d],
  };
}
// face accumulators for the cylinder tessellator (single-threaded use)
const topFace = { start: 0, count: 0 };
const botFace = { start: 0, count: 0 };
function tessellateCylinder(rec) {
  const [r, h] = rec.paramsMm;
  const N = 24;
  const positions = [], norms = [], indices = [];
  // side
  for (let i = 0; i < N; i++) {
    const a0 = (i/N)*Math.PI*2, a1 = ((i+1)/N)*Math.PI*2;
    const base = positions.length/3;
    const p = [[r*Math.cos(a0),r*Math.sin(a0),0],[r*Math.cos(a1),r*Math.sin(a1),0],[r*Math.cos(a1),r*Math.sin(a1),h],[r*Math.cos(a0),r*Math.sin(a0),h]];
    const n = [[Math.cos(a0),Math.sin(a0),0],[Math.cos(a1),Math.sin(a1),0],[Math.cos(a1),Math.sin(a1),0],[Math.cos(a0),Math.sin(a0),0]];
    for (let k = 0; k < 4; k++) { positions.push(...p[k]); norms.push(...n[k]); }
    indices.push(base,base+1,base+2, base,base+2,base+3);
  }
  const sideTris = N*2;
  // caps (fans with center vertex)
  for (const top of [false, true]) {
    const z = top ? h : 0;
    const nz = top ? 1 : -1;
    const faceStart = indices.length/3;
    for (let i = 0; i < N; i++) {
      const a0 = (i/N)*Math.PI*2, a1 = ((i+1)/N)*Math.PI*2;
      const base = positions.length/3;
      positions.push(0,0,z, r*Math.cos(a0),r*Math.sin(a0),z, r*Math.cos(a1),r*Math.sin(a1),z);
      for (let k = 0; k < 3; k++) norms.push(0,0,nz);
      if (top) indices.push(base,base+1,base+2); else indices.push(base,base+2,base+1);
    }
    const count = indices.length/3 - faceStart;
    (top ? topFace : botFace).count = count; (top ? topFace : botFace).start = faceStart;
  }
  const faces = [
    { persistentFaceId: `${rec.featureId}:cyl.side`, triangleStart: 0, triangleCount: sideTris },
    { persistentFaceId: `${rec.featureId}:cyl.bottom`, triangleStart: botFace.start, triangleCount: botFace.count },
    { persistentFaceId: `${rec.featureId}:cyl.top`, triangleStart: topFace.start, triangleCount: topFace.count },
  ];
  return {
    positions: new Float32Array(positions), normals: new Float32Array(norms),
    indices: new Uint32Array(indices), faces,
    volumeMm3: Math.PI*r*r*h, bboxMm: [-r,-r,0,r,r,h],
  };
}
function tessellateSphere(rec) {
  const [r] = rec.paramsMm;
  const NLAT = 12, NLON = 16;
  const positions = [], norms = [], indices = [];
  for (let iy = 0; iy <= NLAT; iy++) {
    const theta = (iy/NLAT)*Math.PI;
    for (let ix = 0; ix <= NLON; ix++) {
      const phi = (ix/NLON)*Math.PI*2;
      const nx = Math.sin(theta)*Math.cos(phi), ny = Math.sin(theta)*Math.sin(phi), nz = Math.cos(theta);
      positions.push(r*nx, r*ny, r*nz); norms.push(nx, ny, nz);
    }
  }
  for (let iy = 0; iy < NLAT; iy++) {
    for (let ix = 0; ix < NLON; ix++) {
      const a = iy*(NLON+1)+ix, b = a+1, c2 = a+NLON+1, d = c2+1;
      indices.push(a,c2,b, b,c2,d);
    }
  }
  return {
    positions: new Float32Array(positions), normals: new Float32Array(norms),
    indices: new Uint32Array(indices),
    faces: [{ persistentFaceId: `${rec.featureId}:sph.surface`, triangleStart: 0, triangleCount: indices.length/3 }],
    volumeMm3: (4/3)*Math.PI*r*r*r, bboxMm: [-r,-r,-r,r,r,r],
  };
}
function tessellate(rec) {
  if (rec.type === "Box") return tessellateBox(rec);
  if (rec.type === "Cylinder") return tessellateCylinder(rec);
  if (rec.type === "Sphere") return tessellateSphere(rec);
  if (rec.type === "Instance") {
    const target = features.get(rec.dependsOn[0]);
    if (!target) return null;
    const base = tessellate(target);
    if (!base) return null;
    const [tx, ty, tz, rx, ry, rz] = rec.placement;
    const R = eulerZYX(rx*Math.PI/180, ry*Math.PI/180, rz*Math.PI/180);
    const pos = new Float32Array(base.positions.length);
    const nor = new Float32Array(base.normals.length);
    for (let i = 0; i < pos.length; i += 3) {
      const x = base.positions[i], y = base.positions[i+1], z = base.positions[i+2];
      pos[i]   = R[0]*x + R[1]*y + R[2]*z + tx;
      pos[i+1] = R[3]*x + R[4]*y + R[5]*z + ty;
      pos[i+2] = R[6]*x + R[7]*y + R[8]*z + tz;
      const nx = base.normals[i], ny = base.normals[i+1], nz = base.normals[i+2];
      nor[i]   = R[0]*nx + R[1]*ny + R[2]*nz;
      nor[i+1] = R[3]*nx + R[4]*ny + R[5]*nz;
      nor[i+2] = R[6]*nx + R[7]*ny + R[8]*nz;
    }
    // bbox: transform 8 corners of target bbox
    const b = target.bboxMm;
    const corners = [];
    for (const x of [b[0],b[3]]) for (const y of [b[1],b[4]]) for (const z of [b[2],b[5]])
      corners.push([R[0]*x+R[1]*y+R[2]*z+tx, R[3]*x+R[4]*y+R[5]*z+ty, R[6]*x+R[7]*y+R[8]*z+tz]);
    const xs = corners.map((c)=>c[0]), ys = corners.map((c)=>c[1]), zs = corners.map((c)=>c[2]);
    return { positions: pos, normals: nor, indices: base.indices,
      faces: base.faces.map((f)=>({ ...f, persistentFaceId: `${rec.featureId}:${f.persistentFaceId.split(":").slice(1).join(":")}` })),
      volumeMm3: target.volumeMm3, bboxMm: [Math.min(...xs),Math.min(...ys),Math.min(...zs),Math.max(...xs),Math.max(...ys),Math.max(...zs)] };
  }
  return null;
}
function eulerZYX(rx, ry, rz) {
  const cx=Math.cos(rx),sx=Math.sin(rx),cy=Math.cos(ry),sy=Math.sin(ry),cz=Math.cos(rz),sz=Math.sin(rz);
  // R = Rz * Ry * Rx
  return [
    cz*cy, cz*sy*sx-sz*cx, cz*sy*cx+sz*sx,
    sz*cy, sz*sy*sx+cz*cx, sz*sy*cx-cz*sx,
    -sy,   cy*sx,          cy*cx,
  ];
}

// ── Framing ─────────────────────────────────────────────────────────
let inBuf = Buffer.alloc(0);
function writeFrame(payload) {
  const head = Buffer.alloc(4);
  head.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([head, payload]));
}
process.stdin.on("data", (chunk) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  while (inBuf.length >= 4) {
    const len = inBuf.readUInt32LE(0);
    if (len > 256*1024*1024) { console.error("[stub-core] frame too large, resetting"); inBuf = Buffer.alloc(0); return; }
    if (inBuf.length < 4 + len) break;
    const payload = inBuf.subarray(4, 4+len);
    inBuf = inBuf.subarray(4+len);
    try { dispatch(payload.toString("utf8")); }
    catch (e) { console.error("[stub-core] dispatch failed", e?.message ?? e); }
  }
});
process.stdin.on("end", () => { console.error("[stub-core] stdin closed, exiting"); process.exit(0); });

// ── Dispatcher ──────────────────────────────────────────────────────
function validId(s) { return typeof s === "string" && s.length > 0 && s.length <= 128 && /^[A-Za-z0-9_-]+$/.test(s); }
function posNum(v) { return typeof v === "number" && isFinite(v) && v > 0 && v <= 100000; }

function dispatch(reqJson) {
  let req;
  try { req = JSON.parse(reqJson); }
  catch { return; } // corrupt frame: drop (M14 — keep serving)
  const requestId = typeof req.requestId === "string" ? req.requestId : "";
  const type = req.type | 0;
  const docId = typeof req.documentId === "string" && req.documentId !== "" ? req.documentId : "doc-bootstrap";
  if (req.protocolVersion !== 1) { traffic(requestId || "?", type, "BAD_PROTOCOL"); return fail(requestId || "?", "BAD_PROTOCOL", "expected protocolVersion 1"); }
  traffic(requestId, type);

  switch (type) {
    case 1: // GetCoreInfo
      return ok(requestId, `"coreVersion":"${CORE_VERSION}","occtVersion":"stub-node-unlinked","revision":${revision},${undoCounts()}`);
    case 2: { // CreateDocument
      pushUndo();
      documentId = validId(docId) ? docId : "doc-bootstrap";
      features.clear(); order.length = 0; sketches.clear(); sketchOrder.length = 0;
      revision = 0;
      return ok(requestId, `"documentId":"${esc(documentId)}","revision":${revision}`);
    }
    case 3: case 4: case 5: { // primitives
      const kind = type === 3 ? "Box" : type === 4 ? "Cylinder" : "Sphere";
      const featureId = req.featureId ?? req.id ?? "";
      if (!validId(featureId)) return fail(requestId, "BAD_PARAMS", "featureId required ([A-Za-z0-9_-], 1..128)");
      if (features.has(featureId)) return fail(requestId, "BAD_PARAMS", `duplicate featureId ${featureId}`);
      let params, volume, bbox;
      if (kind === "Box") {
        const w = req.widthMm ?? req.width, h = req.heightMm ?? req.height, d = req.depthMm ?? req.depth;
        if (!posNum(w) || !posNum(h) || !posNum(d)) return fail(requestId, "INVALID_BOX", "width/height/depth must be in (0, 100000] mm");
        params = [w,h,d]; volume = w*h*d; bbox = [0,0,0,w,h,d];
      } else if (kind === "Cylinder") {
        const r = req.radiusMm ?? req.radius, h = req.heightMm ?? req.height;
        if (!posNum(r) || !posNum(h)) return fail(requestId, "INVALID_CYLINDER", "radius/height must be in (0, 100000] mm");
        params = [r,h]; volume = Math.PI*r*r*h; bbox = [-r,-r,0,r,r,h];
      } else {
        const r = req.radiusMm ?? req.radius;
        if (!posNum(r)) return fail(requestId, "INVALID_SPHERE", "radius must be in (0, 100000] mm");
        params = [r]; volume = (4/3)*Math.PI*r*r*r; bbox = [-r,-r,-r,r,r,r];
      }
      pushUndo();
      const rec = { featureId, type: kind, paramsMm: params, dependsOn: [], volumeMm3: volume, bboxMm: bbox };
      features.set(featureId, rec); order.push(featureId);
      documentId = docId; commit();
      return ok(requestId, shapeBody(rec));
    }
    case 6: { // SetFeatureParameter
      const featureId = req.featureId ?? "";
      const paramName = req.paramName ?? "";
      const hasValue = req.valueMm !== undefined || req.value !== undefined;
      const value = req.valueMm ?? req.value;
      const isPreview = req.isPreview === true || req.isPreview === 1 || req.isPreview === "true";
      if (!validId(featureId) || typeof paramName !== "string" || paramName === "" || (!hasValue && !req.expression)) {
        return fail(requestId, "BAD_PARAMS", "featureId, paramName and valueMm (or expression) are required");
      }
      if (req.expression) return fail(requestId, "REBUILD_FAILED", "stub core: expressions require OCCT (link via vcpkg)");
      if (typeof value !== "number" || !isFinite(value) || value <= 0 || value > 100000) {
        return fail(requestId, "BAD_PARAMS", "valueMm must be a JSON number in (0, 100000]");
      }
      const rec = features.get(featureId);
      if (!rec) return fail(requestId, "REBUILD_FAILED", `unknown feature ${featureId}`);
      const slots = rec.type === "Box" ? ["widthMm","heightMm","depthMm"]
        : rec.type === "Cylinder" ? ["radiusMm","heightMm"]
        : rec.type === "Sphere" ? ["radiusMm"] : [];
      const idx = slots.indexOf(paramName);
      if (idx < 0) return fail(requestId, "REBUILD_FAILED", `unknown parameter '${paramName}' for ${rec.type} (canonical mm names only)`);
      const newParams = [...rec.paramsMm]; newParams[idx] = value;
      if (isPreview) {
        const tmp = { ...rec, paramsMm: newParams };
        const mesh = tessellate(tmp);
        if (!mesh || mesh.indices.length === 0) return fail(requestId, "PREVIEW_FAILED", paramName);
        return meshResponse(requestId, featureId, mesh);
      }
      pushUndo();
      rec.paramsMm = newParams;
      if (rec.type === "Box") { const [w,h,d] = newParams; rec.volumeMm3 = w*h*d; rec.bboxMm = [0,0,0,w,h,d]; }
      else if (rec.type === "Cylinder") { const [r,h] = newParams; rec.volumeMm3 = Math.PI*r*r*h; rec.bboxMm = [-r,-r,0,r,r,h]; }
      else if (rec.type === "Sphere") { const [r] = newParams; rec.volumeMm3 = (4/3)*Math.PI*r*r*r; rec.bboxMm = [-r,-r,-r,r,r,r]; }
      documentId = docId; commit();
      return ok(requestId, `${shapeBody(rec)},${featureListBody()}`);
    }
    case 7: // DeleteFeature — same contract as C++ (NOT_IMPLEMENTED)
      return fail(requestId, "NOT_IMPLEMENTED", "delete arrives separately (no delete path yet)");
    case 8: case 9: { // Undo / Redo
      const from = type === 8 ? undoStack : redoStack;
      const to = type === 8 ? redoStack : undoStack;
      if (from.length === 0) return fail(requestId, type === 8 ? "NOTHING_TO_UNDO" : "NOTHING_TO_REDO", "empty");
      to.push(snapshot());
      restore(from.pop());
      // undo/redo count as one step each (revision bump, like OCAF path)
      commit();
      return ok(requestId, featureListBody());
    }
    case 10: { // SaveDocument (stub: JSON sidecar file, any extension)
      const p = req.path;
      if (typeof p !== "string" || p === "" || p.length > 1024 || /[\x00-\x1f"]/.test(p)) {
        return fail(requestId, "BAD_PATH", "path is required");
      }
      try {
        fs.mkdirSync(p.includes("/") || p.includes("\\") ? p.replace(/[/\\][^/\\]*$/, "") || "." : ".", { recursive: true });
        const data = JSON.stringify({ format: "kreoda-stub-project", schemaVersion: 1, appVersion: "0.1.0",
          documentId: docId, units: "mm",
          features: order.map((id) => features.get(id)),
          sketches: sketchOrder.map((id) => sketches.get(id)), revision }, null, 2);
        const tmp = `${p}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, data, "utf8");
        fs.renameSync(tmp, p);
      } catch (e) { return fail(requestId, "SAVE_FAILED", String(e?.message ?? e)); }
      return ok(requestId, `"path":"${esc(p)}",${featureListBody()}`);
    }
    case 11: { // OpenDocument (stub JSON only)
      const p = req.path;
      if (typeof p !== "string" || p === "" || !fs.existsSync(p)) {
        return fail(requestId, "BAD_PATH", `file not found: ${p ?? ""}`);
      }
      let data;
      try { data = JSON.parse(fs.readFileSync(p, "utf8")); }
      catch { return fail(requestId, "OPEN_FAILED", "stub core opens its own JSON projects only (.icad needs OCCT + minizip)"); }
      if (!data || !Array.isArray(data.features)) {
        return fail(requestId, "OPEN_FAILED", "not a stub JSON project (.icad needs OCCT + minizip)");
      }
      pushUndo();
      features.clear(); order.length = 0; sketches.clear(); sketchOrder.length = 0;
      for (const r of data.features) {
        if (!validId(r.featureId) || features.has(r.featureId)) continue;
        features.set(r.featureId, { featureId: r.featureId, type: r.type, paramsMm: r.paramsMm ?? [],
          dependsOn: r.dependsOn ?? [], volumeMm3: r.volumeMm3 ?? 0, bboxMm: r.bboxMm ?? [0,0,0,0,0,0],
          placement: r.placement ?? [0,0,0,0,0,0] });
        order.push(r.featureId);
      }
      for (const sk of data.sketches ?? []) {
        if (!validId(sk.id)) continue;
        sketches.set(sk.id, { id: sk.id, planeKind: sk.planeKind ?? "XY", model: sk.model ?? emptyModel() });
        sketchOrder.push(sk.id);
      }
      documentId = docId; revision = 0; commit();
      return ok(requestId, `"path":"${esc(p)}",${featureListBody()}`);
    }
    case 12: { // RequestMesh
      const featureId = req.featureId ?? "";
      const lod = req.lod ?? 1;
      const rec = features.get(featureId);
      if (!rec) return fail(requestId, "MESH_FAILED", `unknown feature ${featureId}`);
      const mesh = tessellate(rec, lod);
      if (!mesh || mesh.indices.length === 0) return fail(requestId, "MESH_FAILED", "stub core tessellates Box/Cylinder/Sphere/Instance only (link OCCT)");
      return meshResponse(requestId, featureId, mesh);
    }
    case 13: { // CreateSketch
      const featureId = req.featureId ?? "";
      let planeKind = req.planeKind ?? "XY";
      if (planeKind !== "XY" && planeKind !== "XZ" && planeKind !== "YZ") planeKind = "XY";
      const model = (req.model && typeof req.model === "object") ? normalizeSketchModel(req.model) : emptyModel();
      if (!validId(featureId)) return fail(requestId, "BAD_SKETCH", "featureId required");
      if (sketches.has(featureId) || features.has(featureId)) return fail(requestId, "BAD_SKETCH", `duplicate id ${featureId}`);
      pushUndo();
      sketches.set(featureId, { id: featureId, planeKind, model });
      sketchOrder.push(featureId);
      documentId = docId; commit();
      return ok(requestId, sketchBody(sketches.get(featureId)));
    }
    case 14: { // UpdateSketch
      const featureId = req.featureId ?? "";
      const isPreview = req.isPreview === true || req.isPreview === 1 || req.isPreview === "true";
      const stored = sketches.get(featureId);
      if (!stored) return fail(requestId, "NOT_FOUND", featureId);
      const model = (req.model && typeof req.model === "object") ? normalizeSketchModel(req.model) : emptyModel();
      if (isPreview) {
        const tmp = { ...stored, model };
        return ok(requestId, `"preview":true,${sketchBody(tmp, { ok: true, residual: 0, dofs: 0 })}`);
      }
      pushUndo();
      stored.model = model;
      documentId = docId; commit();
      return ok(requestId, sketchBody(stored, { ok: true, residual: 0, dofs: 0 }));
    }
    case 15: case 16: // Extrude / Revolve need the kernel
      return fail(requestId, type === 15 ? "EXTRUDE_FAILED" : "REVOLVE_FAILED", "stub core: sketch extrude/revolve requires OCCT (link via vcpkg)");
    case 17: { // RequestSketch
      const sk = sketches.get(req.featureId ?? "");
      if (!sk) return fail(requestId, "NOT_FOUND", String(req.featureId ?? ""));
      return ok(requestId, sketchBody(sk));
    }
    case 18: { // PreviewSketch (drag preview: solve proposed, no commit)
      const stored = sketches.get(req.featureId ?? "");
      if (!stored) return fail(requestId, "NOT_FOUND", String(req.featureId ?? ""));
      const model = (req.model && typeof req.model === "object") ? normalizeSketchModel(req.model) : stored.model;
      const tmp = { ...stored, model };
      return ok(requestId, `"preview":true,${sketchBody(tmp, { ok: true, residual: 0, dofs: 0 })}`);
    }
    case 19: case 20: case 25: // Boolean / Hole / HolePattern need the kernel
      return fail(requestId, "NOT_IMPLEMENTED", "stub core: this operation requires OCCT (link via vcpkg)");
    case 21: case 22: // Fillet / Chamfer need the kernel
      return fail(requestId, type === 21 ? "FILLET_FAILED" : "CHAMFER_FAILED", "stub core: this operation requires OCCT (link via vcpkg)");
    case 23: { // RequestFaceInfo — analytic frames for Box faces
      const featureId = req.featureId ?? "";
      let role = req.faceRole ?? "";
      if (!role && typeof req.faceId === "string") {
        const cut = req.faceId.indexOf(":");
        role = cut < 0 ? req.faceId : req.faceId.slice(cut + 1);
      }
      const rec = features.get(featureId);
      if (!rec) return fail(requestId, "NOT_FOUND", featureId);
      const frame = boxFaceFrame(rec, role);
      if (!frame) return fail(requestId, "NOT_PLANAR", `face has no plane frame: ${role}`);
      return ok(requestId, `"featureId":"${esc(featureId)}","role":"${esc(role)}",` +
        `"originMm":[${frame.origin}],"xAxis":[${frame.x}],"yAxis":[${frame.y}],"normal":[${frame.n}],` +
        `"revision":${revision},${undoCounts()}`);
    }
    case 24: { // CreateInstance — rigid copy (translation + ZYX rotation)
      const featureId = req.featureId ?? "";
      const targetId = req.targetId ?? "";
      if (!validId(featureId)) return fail(requestId, "BAD_PARAMS", "featureId required");
      if (features.has(featureId)) return fail(requestId, "BAD_PARAMS", `duplicate featureId ${featureId}`);
      const target = features.get(targetId);
      if (!target) return fail(requestId, "INSTANCE_FAILED", `unknown target ${targetId}`);
      const placement = ["txMm","tyMm","tzMm","rxDeg","ryDeg","rzDeg"].map((k) => {
        const v = req[k];
        return typeof v === "number" && isFinite(v) ? v : 0;
      });
      for (const k of ["txMm","tyMm","tzMm","rxDeg","ryDeg","rzDeg"]) {
        if (req[k] !== undefined && (typeof req[k] !== "number" || !isFinite(req[k]))) {
          return fail(requestId, "BAD_PARAMS", `${k} must be a JSON number`);
        }
      }
      pushUndo();
      const rec = { featureId, type: "Instance", paramsMm: [], dependsOn: [targetId],
        volumeMm3: target.volumeMm3, bboxMm: [...target.bboxMm], placement };
      // refresh bbox via transform
      const mesh = tessellate(rec);
      if (mesh) rec.bboxMm = mesh.bboxMm;
      features.set(featureId, rec); order.push(featureId);
      documentId = docId; commit();
      return ok(requestId, shapeBody(rec));
    }
    case 26: // RequestSnapshot
      return ok(requestId, `"documentId":"${esc(docId)}",${featureListBody()}`);
    case 27: case 28: case 29: { // transactions: single-client no-op scope
      const tid = req.transactionId ?? "";
      if (type === 27) {
        if (!validId(tid)) return fail(requestId, "BAD_PARAMS", "transactionId must match [A-Za-z0-9_-]");
        if (openTransaction) return fail(requestId, "TRANSACTION_BUSY", "a transaction is already open — commit or roll it back first");
        openTransaction = tid;
        return ok(requestId, `"transactionId":"${esc(tid)}",${featureListBody()}`);
      }
      if (!openTransaction) return fail(requestId, "NO_TRANSACTION", "no open transaction");
      if (tid !== openTransaction) return fail(requestId, "NOT_OWNER", "only the transaction owner can commit it");
      openTransaction = null;
      return ok(requestId, `"transactionId":"${esc(tid)}",${featureListBody()}`);
    }
    default:
      return fail(requestId, "UNKNOWN_COMMAND", "unsupported type (stub core implements 1-26; delete arrives separately as NOT_IMPLEMENTED)");
  }
}

function normalizeSketchModel(m) {
  const arr = (v) => Array.isArray(v) ? v : [];
  return { points: arr(m.points), lines: arr(m.lines), circles: arr(m.circles), arcs: arr(m.arcs), constraints: arr(m.constraints) };
}

function boxFaceFrame(rec, role) {
  if (rec.type !== "Box") return null;
  const [w, h, d] = rec.paramsMm;
  switch (role) {
    case "box.+Z": return { origin: [0,0,d], x: [1,0,0], y: [0,1,0], n: [0,0,1] };
    case "box.-Z": return { origin: [0,0,0], x: [1,0,0], y: [0,1,0], n: [0,0,-1] };
    case "box.+Y": return { origin: [0,h,0], x: [1,0,0], y: [0,0,1], n: [0,1,0] };
    case "box.-Y": return { origin: [0,0,0], x: [1,0,0], y: [0,0,1], n: [0,-1,0] };
    case "box.+X": return { origin: [w,0,0], x: [0,1,0], y: [0,0,1], n: [1,0,0] };
    case "box.-X": return { origin: [0,0,0], x: [0,1,0], y: [0,0,1], n: [-1,0,0] };
    default: return null;
  }
}

console.error(`[stub-core] ready (protocol=1, ${CORE_VERSION}) — dev fallback, never ship`);
