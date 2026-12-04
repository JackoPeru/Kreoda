// Minimal FlatBuffers reader for the small MeshUpdate schema in
// schemas/cad_protocol.fbs. Deliberately dependency-free: the headless
// runtime must install from the standard library plus the Kreoda core.
// This is a reader only; the authoritative writer stays in the C++ core.

export interface FaceRange {
  persistentFaceId: string;
  triangleStart: number;
  triangleCount: number;
}

export interface EdgeRange {
  persistentEdgeId: string;
  vertexStart: number;
  vertexCount: number;
}

export interface MeshData {
  featureId: string;
  bodyId: string;
  lod: number;
  requestId: string;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  edgeVertices: Float32Array;
  faces: FaceRange[];
  edges: EdgeRange[];
  volumeMm3: number;
  bboxMm: [number, number, number, number, number, number];
  revision: bigint;
  curvatureMaxAbsPerMm: Float32Array | null;
}

class Table {
  constructor(
    readonly buf: Buffer,
    readonly pos: number,
  ) {}

  private fieldOffset(field: number): number {
    const soffset = this.buf.readInt32LE(this.pos);
    const vtable = this.pos - soffset;
    const vtableLen = this.buf.readUInt16LE(vtable);
    const slot = 4 + field * 2;
    if (slot + 2 > vtableLen) return 0;
    return this.buf.readUInt16LE(vtable + slot);
  }

  offset(field: number): number {
    const o = this.fieldOffset(field);
    return o === 0 ? 0 : this.pos + o;
  }

  scalar(field: number, read: (b: Buffer, p: number) => number): number {
    const p = this.offset(field);
    return p === 0 ? 0 : read(this.buf, p);
  }

  u32(field: number): number {
    return this.scalar(field, (b, p) => b.readUInt32LE(p));
  }

  i64(field: number): bigint {
    const p = this.offset(field);
    return p === 0 ? 0n : this.buf.readBigInt64LE(p);
  }

  double(field: number): number {
    return this.scalar(field, (b, p) => b.readDoubleLE(p));
  }

  string(field: number): string {
    const p = this.offset(field);
    if (p === 0) return "";
    const start = p + this.buf.readUInt32LE(p);
    const len = this.buf.readUInt32LE(start);
    return this.buf.toString("utf8", start + 4, start + 4 + len);
  }

  vectorStart(field: number): { start: number; length: number } | null {
    const p = this.offset(field);
    if (p === 0) return null;
    const start = p + this.buf.readUInt32LE(p);
    return { start, length: this.buf.readUInt32LE(start) };
  }

  bytes(field: number): Buffer {
    const v = this.vectorStart(field);
    if (!v) return Buffer.alloc(0);
    return this.buf.subarray(v.start + 4, v.start + 4 + v.length);
  }

  tableAt(absolute: number): Table {
    return new Table(this.buf, absolute);
  }

  tableVector(field: number): Table[] {
    const v = this.vectorStart(field);
    if (!v) return [];
    const out: Table[] = [];
    for (let i = 0; i < v.length; i++) {
      const slot = v.start + 4 + i * 4;
      out.push(new Table(this.buf, slot + this.buf.readUInt32LE(slot)));
    }
    return out;
  }
}

function asFloat32(bytes: Buffer): Float32Array {
  // Copy: Buffer views are not guaranteed to stay alive across the session.
  const copy = Buffer.from(bytes);
  const aligned = copy.byteOffset % 4 === 0 ? copy : Buffer.from(copy);
  return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
}

function asUint32(bytes: Buffer): Uint32Array {
  const copy = Buffer.from(bytes);
  const aligned = copy.byteOffset % 4 === 0 ? copy : Buffer.from(copy);
  return new Uint32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
}

export function decodeMeshUpdate(payload: Buffer): MeshData {
  if (payload.length < 8) throw new Error("mesh payload is too short");
  const rootOffset = payload.readUInt32LE(0);
  const root = new Table(payload, rootOffset);
  const faces = root.tableVector(11).map((t) => ({
    persistentFaceId: t.string(0),
    triangleStart: t.u32(1),
    triangleCount: t.u32(2),
  }));
  const edges = root.tableVector(12).map((t) => ({
    persistentEdgeId: t.string(0),
    vertexStart: t.u32(1),
    vertexCount: t.u32(2),
  }));
  // bbox_mm is a [double] vector: the vector length is in elements, not
  // bytes (unlike the packed [ubyte] buffers).
  const bboxVec = root.vectorStart(14);
  const bbox: number[] = [];
  if (bboxVec) {
    for (let i = 0; i < Math.min(bboxVec.length, 6); i++) {
      bbox.push(payload.readDoubleLE(bboxVec.start + 4 + i * 8));
    }
  }
  while (bbox.length < 6) bbox.push(0);
  const curvature = root.bytes(16);
  return {
    featureId: root.string(0),
    bodyId: root.string(1),
    lod: root.scalar(2, (b, p) => b.readInt8(p)),
    requestId: root.string(3),
    positions: asFloat32(root.bytes(7)),
    normals: asFloat32(root.bytes(8)),
    indices: asUint32(root.bytes(9)),
    edgeVertices: asFloat32(root.bytes(10)),
    faces,
    edges,
    volumeMm3: root.double(13),
    bboxMm: bbox.slice(0, 6) as [number, number, number, number, number, number],
    revision: root.i64(15),
    curvatureMaxAbsPerMm: curvature.length > 0 ? asFloat32(curvature) : null,
  };
}
