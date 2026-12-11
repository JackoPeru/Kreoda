import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { type AddressInfo, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { test } from "node:test";
import { COMMAND, CoreError } from "../core/session.js";
import { RelayTransport } from "../core/relay.js";

const SESSION_ID = "3f1fc248-e0a1-4f90-bd0e-9efb96b96d24";
const DOCUMENT_ID = "doc-relay-test";

interface Request {
  requestId: string;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

interface Peer {
  sendJson(value: unknown): void;
  sendBinary(value: Buffer): void;
  close(): void;
}

interface TestServer {
  port: number;
  next(method: string): Promise<Request>;
  reply(request: Request, payload: Record<string, unknown>): void;
  event(value: unknown): void;
  binary(value: Buffer): void;
  count(method: string): number;
  close(): Promise<void>;
}

function serverFrame(opcode: number, payload: Buffer): Buffer {
  const header = payload.length < 126
    ? Buffer.from([0x80 | opcode, payload.length])
    : payload.length <= 0xffff
      ? Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff])
      : Buffer.from([0x80 | opcode, 127, 0, 0, 0, 0, 0, 0, (payload.length >>> 24) & 0xff, (payload.length >>> 16) & 0xff, (payload.length >>> 8) & 0xff, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

function makeMeshFrame(featureId: string, lod: number, requestId: string, revision: number): Buffer {
  const table = 48;
  const buffer = Buffer.alloc(160);
  buffer.writeUInt32LE(table, 0);
  buffer.writeUInt16LE(38, 4); // 17 fields through curvatureMaxAbsPerMm.
  buffer.writeUInt16LE(32, 6);
  buffer.writeUInt16LE(4, 8);
  buffer.writeUInt16LE(8, 10);
  buffer.writeUInt16LE(12, 12);
  buffer.writeUInt16LE(16, 14);
  buffer.writeUInt16LE(24, 38); // field 15: revision
  buffer.writeInt32LE(table - 4, table);
  buffer.writeInt8(lod, table + 12);
  buffer.writeBigInt64LE(BigInt(revision), table + 24);

  let next = table + 32;
  const putString = (fieldOffset: number, value: string): void => {
    next = (next + 3) & ~3;
    const pointer = table + fieldOffset;
    buffer.writeUInt32LE(next - pointer, pointer);
    const length = Buffer.byteLength(value);
    buffer.writeUInt32LE(length, next);
    buffer.write(value, next + 4, "utf8");
    buffer[next + 4 + length] = 0;
    next += 5 + length;
  };
  putString(4, featureId);
  putString(8, featureId);
  putString(16, requestId);
  return buffer.subarray(0, next);
}

function parseClientFrame(data: Buffer, peer: Peer, receive: (text: string) => void): Buffer {
  let offset = 0;
  while (data.length - offset >= 2) {
    const opcode = data[offset]! & 0x0f;
    const masked = (data[offset + 1]! & 0x80) !== 0;
    let length = data[offset + 1]! & 0x7f;
    let headerLength = 2;
    if (length === 126) {
      if (data.length - offset < 4) break;
      length = data.readUInt16BE(offset + 2);
      headerLength = 4;
    } else if (length === 127) {
      if (data.length - offset < 10) break;
      const wide = data.readBigUInt64BE(offset + 2);
      if (wide > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("test WebSocket frame too large");
      length = Number(wide);
      headerLength = 10;
    }
    const maskLength = masked ? 4 : 0;
    if (data.length - offset < headerLength + maskLength + length) break;
    const mask = masked ? data.subarray(offset + headerLength, offset + headerLength + 4) : null;
    const start = offset + headerLength + maskLength;
    const payload = Buffer.from(data.subarray(start, start + length));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
    offset = start + length;
    if (opcode === 0x1) receive(payload.toString("utf8"));
    else if (opcode === 0x8) peer.close();
    else if (opcode === 0x9) peer.sendBinary(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
  }
  return data.subarray(offset);
}

async function createTestServer(): Promise<TestServer> {
  const server = createServer();
  const requests: Request[] = [];
  const waiters: { method: string; resolve: (request: Request) => void }[] = [];
  let peer: Peer | null = null;
  const counts = new Map<string, number>();
  server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    const key = request.headers["sec-websocket-key"];
    if (typeof key !== "string") { socket.destroy(); return; }
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write([
      "HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`, "", "",
    ].join("\r\n"));
    const current: Peer = {
      sendJson(value) { socket.write(serverFrame(0x1, Buffer.from(JSON.stringify(value)))); },
      sendBinary(value) { socket.write(serverFrame(0x2, value)); },
      close() {
        if (socket.destroyed || socket.writableEnded) return;
        try { socket.write(serverFrame(0x8, Buffer.alloc(0))); socket.end(); } catch { socket.destroy(); }
      },
    };
    peer = current;
    let buffered: Buffer = Buffer.from(head) as Buffer;
    const receive = (text: string): void => {
      const value = JSON.parse(text) as Request;
      counts.set(value.method, (counts.get(value.method) ?? 0) + 1);
      const waiter = waiters.findIndex((entry) => entry.method === value.method);
      if (waiter >= 0) waiters.splice(waiter, 1)[0]!.resolve(value);
      else requests.push(value);
    };
    const process = (): void => { buffered = parseClientFrame(buffered, current, receive); };
    process();
    socket.on("data", (chunk) => { buffered = Buffer.concat([buffered, typeof chunk === "string" ? Buffer.from(chunk) : chunk]); process(); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    next(method) {
      const index = requests.findIndex((request) => request.method === method);
      if (index >= 0) return Promise.resolve(requests.splice(index, 1)[0]!);
      return new Promise((resolve) => waiters.push({ method, resolve }));
    },
    reply(request, payload) {
      if (!peer) throw new Error("WebSocket peer not connected");
      peer.sendJson({ requestId: request.requestId, ok: true, ...payload });
    },
    event(value) {
      if (!peer) throw new Error("WebSocket peer not connected");
      peer.sendJson(value);
    },
    binary(value) {
      if (!peer) throw new Error("WebSocket peer not connected");
      peer.sendBinary(value);
    },
    count(method) {
      return counts.get(method) ?? 0;
    },
    async close() {
      peer?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function relay(server: TestServer): RelayTransport {
  return new RelayTransport({ url: `ws://127.0.0.1:${server.port}`, deviceId: "device-test", credential: "secret-test-credential" });
}

const TEST_SESSION_TOKEN = "t".repeat(43);

async function authenticateDevice(server: TestServer): Promise<void> {
  const approval = await server.next("authenticate");
  assert.deepEqual(approval.params, { deviceId: "device-test", credential: "secret-test-credential" });
  server.reply(approval, { deviceId: "device-test", sessionToken: TEST_SESSION_TOKEN });
}

async function authenticated(server: TestServer, transport: RelayTransport, revision = 1): Promise<void> {
  const starting = transport.start();
  await authenticateDevice(server);
  const hello = await server.next("hello");
  assert.equal(hello.params["deviceId"], "device-test");
  assert.equal(hello.params["token"], TEST_SESSION_TOKEN);
  assert.equal(hello.params["protocolVersion"], 1);
  assert.deepEqual(hello.params["capabilities"], ["binary-mesh-v1"]);
  server.reply(hello, { sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision, capabilities: ["binary-mesh-v1"] });
  const snapshot = await server.next("snapshot");
  server.reply(snapshot, {
    sessionId: SESSION_ID,
    documentId: DOCUMENT_ID,
    revision,
    features: [{ featureId: "shape", type: "Box", paramsMm: [], dependsOn: [], expressions: {}, refExtra: "", bodyId: "body-shape", bodyTip: true }],
    sketches: [],
    datums: [],
    bodies: [{ bodyId: "body-shape", tip: "shape", history: ["shape"], visible: true }],
    tips: ["shape"],
  });
  await starting;
}

test("RelayTransport rejects unsafe WebSocket URLs", () => {
  assert.doesNotThrow(() => new RelayTransport({ url: "ws://[::1]:8787/session", deviceId: "d", credential: "secret" }));
  assert.doesNotThrow(() => new RelayTransport({ url: "wss://relay.example/session", deviceId: "d", credential: "secret" }));
  const assignedPrivate = Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
    .filter((entry) => !entry.internal && entry.family === "IPv4" &&
      (/^10\./.test(entry.address) || /^192\.168\./.test(entry.address) || /^172\.(1[6-9]|2\d|3[01])\./.test(entry.address)))
    .map((entry) => entry.address);
  for (const address of assignedPrivate) {
    assert.doesNotThrow(() => new RelayTransport({ url: `ws://${address}:8787/session`, deviceId: "d", credential: "secret" }));
  }
  const assignedSet = new Set(assignedPrivate);
  const unassignedPrivate = Array.from({ length: 254 }, (_, index) => `192.168.255.${index + 1}`)
    .find((address) => !assignedSet.has(address));
  if (unassignedPrivate) {
    assert.throws(() => new RelayTransport({ url: `ws://${unassignedPrivate}:8787/session`, deviceId: "d", credential: "secret" }), CoreError);
  }
  for (const url of ["ws://example.com", "ws://127.0.0.1?token=x", "ws://user@localhost/", "https://localhost/"]) {
    assert.throws(() => new RelayTransport({ url, deviceId: "d", credential: "secret" }), CoreError);
  }
});

test("RelayTransport ignores unauthenticated hello identity", async (t) => {
  const server = await createTestServer();
  const transport = relay(server);
  t.after(async () => { await transport.close(); await server.close(); });
  const starting = transport.start();
  await authenticateDevice(server);
  const hello = await server.next("hello");
  server.reply(hello, { ok: false, errorCode: "BAD_HELLO", error: "authentication failed", sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision: 99 });
  await assert.rejects(starting, (error: unknown) => error instanceof CoreError && error.code === "BAD_HELLO");
  assert.equal(server.count("snapshot"), 0);
  await assert.rejects(transport.snapshot(), (error: unknown) => error instanceof CoreError && error.code === "NOT_AUTHED");
});

test("RelayTransport pins authenticated snapshot lineage and fences commands", async (t) => {
  const server = await createTestServer();
  const transport = relay(server);
  t.after(async () => { await transport.close(); await server.close(); });
  await authenticated(server, transport);

  const facePromise = transport.request(COMMAND.RequestFaceInfo, { featureId: "shape", faceRole: "top" });
  const face = await server.next("invoke");
  assert.equal(face.params["type"], COMMAND.RequestFaceInfo);
  assert.equal(face.params["baseRevision"], 1);
  assert.equal(face.params["documentId"], DOCUMENT_ID);
  server.reply(face, { status: "ok", revision: 2, result: { originMm: [0, 0, 1] } });
  assert.equal((await facePromise).revision, 2);

  const queryPromise = transport.request(COMMAND.RequestSessionQuery, { method: "getBodies", params: {} });
  const query = await server.next("getBodies");
  assert.equal(query.sessionId, SESSION_ID);
  server.event({ event: "snapshot-required", sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision: 99 });
  server.reply(query, { result: { revision: 2, bodies: [] } });
  assert.equal((await queryPromise).status, "ok");
  await assert.rejects(
    transport.request(COMMAND.RequestSessionQuery, { method: "setSelection", params: { ids: ["shape"] } }),
    (error: unknown) => error instanceof CoreError && error.code === "PERMISSION_DENIED",
  );
  await assert.rejects(
    transport.request(COMMAND.RequestSessionQuery, { method: "clearSelection", params: {} }),
    (error: unknown) => error instanceof CoreError && error.code === "PERMISSION_DENIED",
  );

  await assert.rejects(transport.request(COMMAND.OpenDocument, { path: "part.icad" }),
    (error: unknown) => error instanceof CoreError && error.code === "PERMISSION_DENIED");
  await assert.rejects(transport.request(COMMAND.SaveDocument, { path: "part.icad" }),
    (error: unknown) => error instanceof CoreError && error.code === "PERMISSION_DENIED");
  for (const pathFields of [
    { outputPath: "part.step" },
    { nested: { FILEname: "part.icad" } },
  ]) {
    await assert.rejects(
      transport.request(COMMAND.CreateBox, { featureId: "blocked", widthMm: 1, ...pathFields }),
      (error: unknown) => error instanceof CoreError && error.code === "PERMISSION_DENIED",
    );
  }

  const beginPromise = transport.request(COMMAND.BeginTransaction, { transactionId: "tx-one" });
  const begin = await server.next("txnBegin");
  assert.equal(begin.params["transactionId"], "tx-one");
  assert.equal(begin.params["documentId"], DOCUMENT_ID);
  server.reply(begin, { transactionId: "tx-one", revision: 2 });
  assert.equal((await beginPromise).revision, 2);

  const inTxnQueryPromise = transport.request(COMMAND.RequestSessionQuery, { method: "getBodies", params: {} }, "tx-one");
  const inTxnQuery = await server.next("getBodies");
  server.reply(inTxnQuery, { result: { revision: 2, bodies: [] } });
  await inTxnQueryPromise;
  const inTxnSnapshotPromise = transport.request(COMMAND.RequestSnapshot, {}, "tx-one");
  const inTxnSnapshot = await server.next("snapshot");
  server.reply(inTxnSnapshot, {
    sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision: 2,
    features: [], sketches: [], datums: [], bodies: [], tips: [],
  });
  assert.equal((await inTxnSnapshotPromise).revision, 2);

  const countBefore = server.count("invoke");
  await assert.rejects(transport.request(COMMAND.CreateBox, { featureId: "blocked", widthMm: 1 }, "tx-other"),
    (error: unknown) => error instanceof CoreError && error.code === "TRANSACTION_BUSY");
  assert.equal(server.count("invoke"), countBefore);

  const joinedPromise = transport.request(COMMAND.CreateBox, { featureId: "joined", widthMm: 2 }, "tx-one");
  const joined = await server.next("invoke");
  assert.equal(joined.params["transactionId"], "tx-one");
  assert.equal(joined.params["baseRevision"], 2); // Joined steps retain transaction base.
  server.reply(joined, { status: "ok", revision: 3 });
  await joinedPromise;

  const secondJoinedPromise = transport.request(COMMAND.CreateBox, { featureId: "joined-two", widthMm: 4 }, "tx-one");
  const secondJoined = await server.next("invoke");
  assert.equal(secondJoined.params["baseRevision"], 2);
  assert.equal(secondJoined.params["transactionId"], "tx-one");
  server.reply(secondJoined, { status: "ok", revision: 3 });
  await secondJoinedPromise;

  const commitPromise = transport.request(COMMAND.CommitTransaction, {}, "tx-one");
  const commit = await server.next("txnCommit");
  assert.equal(commit.params["transactionId"], "tx-one");
  server.reply(commit, { transactionId: "tx-one", revision: 3 });
  assert.equal((await commitPromise).revision, 3);

  const nextPromise = transport.request(COMMAND.CreateBox, { featureId: "next", widthMm: 3 });
  const next = await server.next("invoke");
  assert.equal(next.params["baseRevision"], 3);
  server.reply(next, { status: "ok", revision: 4 });
  await nextPromise;

  const rollbackBeginPromise = transport.request(COMMAND.BeginTransaction, {}, "tx-two");
  const rollbackBegin = await server.next("txnBegin");
  server.reply(rollbackBegin, { transactionId: "tx-two", revision: 4 });
  await rollbackBeginPromise;
  const rollbackPromise = transport.request(COMMAND.RollbackTransaction, {}, "tx-two");
  const rollback = await server.next("txnRollback");
  assert.equal(rollback.params["transactionId"], "tx-two");
  server.reply(rollback, { transactionId: "tx-two", revision: 4 });
  await rollbackPromise;
});

test("RelayTransport rolls back transaction whose begin revision changed", async (t) => {
  const server = await createTestServer();
  const transport = relay(server);
  t.after(async () => { await transport.close(); await server.close(); });
  await authenticated(server, transport, 4);
  const beginning = transport.request(COMMAND.BeginTransaction, {}, "tx-stale");
  const begin = await server.next("txnBegin");
  server.reply(begin, { transactionId: "tx-stale", revision: 5 });
  const rollback = await server.next("txnRollback");
  assert.equal(rollback.params["transactionId"], "tx-stale");
  server.reply(rollback, { transactionId: "tx-stale", revision: 5 });
  await assert.rejects(beginning, (error: unknown) => error instanceof CoreError && error.code === "NEED_FULL_SNAPSHOT");
  assert.equal(server.count("txnBegin"), 1);
  assert.equal(server.count("txnRollback"), 1);
  assert.equal(server.count("invoke"), 0);
});

test("RelayTransport snapshots and rolls back when txnBegin omits revision", async (t) => {
  const server = await createTestServer();
  const transport = relay(server);
  t.after(async () => { await transport.close(); await server.close(); });
  await authenticated(server, transport, 4);

  const beginning = transport.request(COMMAND.BeginTransaction, {}, "tx-missing-revision");
  const begin = await server.next("txnBegin");
  server.reply(begin, { transactionId: "tx-missing-revision" });
  const snapshot = await server.next("snapshot");
  server.reply(snapshot, {
    sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision: 5,
    features: [], sketches: [], datums: [],
  });
  const rollback = await server.next("txnRollback");
  assert.equal(rollback.params["transactionId"], "tx-missing-revision");
  server.reply(rollback, { transactionId: "tx-missing-revision", revision: 5 });
  await assert.rejects(beginning, (error: unknown) => error instanceof CoreError && error.code === "NEED_FULL_SNAPSHOT");
  assert.equal(server.count("txnCommit"), 0);
  assert.equal(server.count("invoke"), 0);
});

test("RelayTransport permits only matching transaction reads of staged state", async (t) => {
  const server = await createTestServer();
  const transport = relay(server);
  t.after(async () => { await transport.close(); await server.close(); });
  await authenticated(server, transport, 1);

  const beginning = transport.request(COMMAND.BeginTransaction, {}, "tx-owner");
  const begin = await server.next("txnBegin");
  server.reply(begin, { transactionId: "tx-owner" });
  const baseline = await server.next("snapshot");
  server.reply(baseline, {
    sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision: 1,
    features: [], sketches: [], datums: [],
  });
  await beginning;

  const bodyQuery = { method: "getBodies", params: {} };
  const beforeDeniedReads = server.count("getBodies") + server.count("snapshot") + server.count("requestMeshLOD");
  await assert.rejects(transport.request(COMMAND.RequestSessionQuery, bodyQuery),
    (error: unknown) => error instanceof CoreError && error.code === "TRANSACTION_BUSY");
  await assert.rejects(transport.request(COMMAND.RequestSessionQuery, bodyQuery, "tx-foreign"),
    (error: unknown) => error instanceof CoreError && error.code === "TRANSACTION_BUSY");
  await assert.rejects(transport.snapshot(),
    (error: unknown) => error instanceof CoreError && error.code === "TRANSACTION_BUSY");
  await assert.rejects(transport.snapshot("tx-foreign"),
    (error: unknown) => error instanceof CoreError && error.code === "TRANSACTION_BUSY");
  await assert.rejects(transport.mesh("shape", 1),
    (error: unknown) => error instanceof CoreError && error.code === "TRANSACTION_BUSY");
  await assert.rejects(transport.mesh("shape", 1, "tx-foreign"),
    (error: unknown) => error instanceof CoreError && error.code === "TRANSACTION_BUSY");
  assert.equal(server.count("getBodies") + server.count("snapshot") + server.count("requestMeshLOD"), beforeDeniedReads);

  const mutation = transport.request(COMMAND.CreateBox, { featureId: "staged", widthMm: 2 }, "tx-owner");
  const invoke = await server.next("invoke");
  assert.equal(invoke.params["baseRevision"], 1);
  assert.equal(invoke.params["transactionId"], "tx-owner");
  server.reply(invoke, { status: "ok", revision: 2 });
  await mutation;

  const reads: [string, Record<string, unknown>][] = [
    ["validateDocument", {}],
    ["validateBody", { bodyId: "body-shape" }],
    ["validateFeature", { featureId: "shape" }],
    ["validateReferences", { ids: ["shape"] }],
    ["measureDistance", { a: "face-a", b: "face-b" }],
    ["measureAngle", { a: "edge-a", b: "edge-b" }],
    ["measureRadius", { referenceId: "edge-a" }],
    ["measureDiameter", { referenceId: "edge-a" }],
    ["measureVolume", { featureId: "shape" }],
    ["measureArea", { featureId: "shape" }],
    ["measureMassProperties", { featureId: "shape" }],
    ["measureMinimumThickness", { featureId: "shape" }],
    ["measureInterferences", { featureIds: ["shape", "other"] }],
    ["getBoundingBox", { featureId: "shape" }],
    ["findFaces", { featureId: "shape" }],
    ["findEdges", { featureId: "shape" }],
    ["getManipulators", { featureId: "shape" }],
  ];
  for (const [method, params] of reads) {
    const pending = transport.request(COMMAND.RequestSessionQuery, { method, params }, "tx-owner");
    const request = await server.next(method);
    assert.equal(request.sessionId, SESSION_ID);
    assert.deepEqual(request.params, params);
    server.reply(request, { result: { revision: 2, valid: true } });
    await pending;
  }

  const snapshotPromise = transport.snapshot("tx-owner");
  const stagedSnapshot = await server.next("snapshot");
  server.reply(stagedSnapshot, {
    sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision: 2,
    features: [{ featureId: "shape", type: "Box", paramsMm: [], dependsOn: [], expressions: {}, refExtra: "", bodyId: "body-shape", bodyTip: true }],
    sketches: [], datums: [], bodies: [{ bodyId: "body-shape", tip: "shape", history: ["shape"], visible: true }], tips: ["shape"],
  });
  assert.equal((await snapshotPromise).revision, 2);

  const meshPromise = transport.mesh("shape", 1, "tx-owner");
  const meshSnapshot = await server.next("snapshot");
  server.reply(meshSnapshot, {
    sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision: 2,
    features: [{ featureId: "shape", type: "Box", paramsMm: [], dependsOn: [], expressions: {}, refExtra: "", bodyId: "body-shape", bodyTip: true }],
    sketches: [], datums: [], bodies: [{ bodyId: "body-shape", tip: "shape", history: ["shape"], visible: true }], tips: ["shape"],
  });
  const meshRequest = await server.next("requestMeshLOD");
  assert.deepEqual(meshRequest.params, { bodyId: "body-shape", documentId: DOCUMENT_ID, expectedRevision: 2, quality: 1 });
  const meshFrame = makeMeshFrame("shape", 1, "relay-staged", 2);
  server.reply(meshRequest, { result: {
    bodyId: "body-shape", byteLength: meshFrame.byteLength, documentId: DOCUMENT_ID,
    featureId: "shape", nativeRequestId: "relay-staged", quality: 1, revision: 2,
    sessionId: SESSION_ID, tipId: "shape",
  } });
  server.binary(meshFrame);
  assert.equal((await meshPromise).revision, 2n);

  const rollingBack = transport.request(COMMAND.RollbackTransaction, {}, "tx-owner");
  const rollback = await server.next("txnRollback");
  server.reply(rollback, { transactionId: "tx-owner", revision: 1 });
  await rollingBack;
  const next = transport.request(COMMAND.CreateBox, { featureId: "after-rollback", widthMm: 3 });
  const nextInvoke = await server.next("invoke");
  assert.equal(nextInvoke.params["baseRevision"], 1);
  server.reply(nextInvoke, { status: "ok", revision: 2 });
  await next;
});

test("RelayTransport uses definitive terminal transaction revision", async (t) => {
  const server = await createTestServer();
  const transport = relay(server);
  t.after(async () => { await transport.close(); await server.close(); });
  await authenticated(server, transport, 1);

  const beginning = transport.request(COMMAND.BeginTransaction, {}, "tx-terminal");
  const begin = await server.next("txnBegin");
  server.reply(begin, { transactionId: "tx-terminal", revision: 1 });
  await beginning;

  const stagedSnapshot = transport.snapshot("tx-terminal");
  const snapshot = await server.next("snapshot");
  server.reply(snapshot, {
    sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision: 2,
    features: [], sketches: [], datums: [],
  });
  await stagedSnapshot;

  const rollingBack = transport.request(COMMAND.RollbackTransaction, {}, "tx-terminal");
  const rollback = await server.next("txnRollback");
  server.reply(rollback, { ok: false, errorCode: "NO_TRANSACTION", error: "already rolled back", revision: 1 });
  await assert.rejects(rollingBack, (error: unknown) => error instanceof CoreError && error.code === "NO_TRANSACTION");

  const next = transport.request(COMMAND.CreateBox, { featureId: "after-terminal", widthMm: 3 });
  const invoke = await server.next("invoke");
  assert.equal(invoke.params["baseRevision"], 1);
  server.reply(invoke, { status: "ok", revision: 2 });
  await next;
});

test("RelayTransport validates mesh header and binary FlatBuffers identity", async (t) => {
  const server = await createTestServer();
  const transport = relay(server);
  t.after(async () => { await transport.close(); await server.close(); });
  await authenticated(server, transport);

  const meshPromise = transport.mesh("shape", 1);
  const refresh = await server.next("snapshot");
  server.reply(refresh, {
    sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision: 1,
    features: [{ featureId: "shape", type: "Box", paramsMm: [], dependsOn: [], expressions: {}, refExtra: "", bodyId: "body-shape", bodyTip: true }],
    sketches: [], datums: [], bodies: [{ bodyId: "body-shape", tip: "shape", history: ["shape"], visible: true }], tips: ["shape"],
  });
  const request = await server.next("requestMeshLOD");
  assert.equal(request.sessionId, SESSION_ID);
  assert.deepEqual(request.params, { bodyId: "body-shape", documentId: DOCUMENT_ID, expectedRevision: 1, quality: 1 });
  const frame = makeMeshFrame("shape", 1, "relay-1", 1);
  server.reply(request, { result: {
    bodyId: "body-shape", byteLength: frame.byteLength, documentId: DOCUMENT_ID,
    featureId: "shape", nativeRequestId: "relay-1", quality: 1, revision: 1,
    sessionId: SESSION_ID, tipId: "shape",
  } });
  // SessionRelay queues authenticated JSON identity header before raw MeshUpdate.
  server.binary(frame);
  const mesh = await meshPromise;
  assert.equal(mesh.featureId, "shape");
  assert.equal(mesh.bodyId, "shape");
  assert.equal(mesh.requestId, "relay-1");
  assert.equal(mesh.revision, 1n);
});

test("RelayTransport rejects snapshot from a different document lineage", async (t) => {
  const server = await createTestServer();
  const transport = relay(server);
  t.after(async () => { await transport.close(); await server.close(); });
  const starting = transport.start();
  await authenticateDevice(server);
  const hello = await server.next("hello");
  server.reply(hello, { sessionId: SESSION_ID, documentId: DOCUMENT_ID, revision: 1 });
  const snapshot = await server.next("snapshot");
  server.reply(snapshot, { sessionId: SESSION_ID, documentId: "other-document", revision: 1, features: [], sketches: [], datums: [] });
  await assert.rejects(starting, (error: unknown) => error instanceof CoreError && error.code === "NEED_FULL_SNAPSHOT");
});

test("RelayTransport close rejects pending requests; timeout closes without replay", async (t) => {
  const server = await createTestServer();
  const transport = relay(server);
  t.after(async () => { await transport.close(); await server.close(); });
  await authenticated(server, transport);

  const waiting = transport.request(COMMAND.CreateBox, { featureId: "pending", widthMm: 1 });
  await server.next("invoke");
  const closing = transport.close();
  await assert.rejects(waiting, (error: unknown) => error instanceof CoreError && error.code === "TRANSPORT_CLOSED");
  await closing;

  const timeoutServer = await createTestServer();
  const timeoutTransport = relay(timeoutServer);
  t.after(async () => { await timeoutTransport.close(); await timeoutServer.close(); });
  await authenticated(timeoutServer, timeoutTransport);
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: (...args: never[]) => void, delay?: number, ...args: never[]) =>
    original(callback, delay === 30_000 ? 50 : delay, ...args)) as unknown as typeof globalThis.setTimeout;
  try {
    const timedOut = timeoutTransport.request(COMMAND.CreateBox, { featureId: "timeout", widthMm: 1 });
    await timeoutServer.next("invoke");
    await assert.rejects(timedOut, (error: unknown) => error instanceof CoreError && error.code === "REQUEST_TIMEOUT");
    assert.equal(timeoutServer.count("invoke"), 1); // no replay.
  } finally {
    globalThis.setTimeout = original;
  }
});
