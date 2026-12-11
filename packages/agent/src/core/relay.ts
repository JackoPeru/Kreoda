import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { COMMAND, CoreError, type CoreResponse, type Snapshot } from "./session.js";
import { decodeMeshUpdate, type MeshData } from "./flatbuffers.js";

export interface RelayOptions {
  url: string;
  deviceId: string;
  credential: string;
}

const CONTROL_VERSION = 1;
const REQUEST_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 500;
const MAX_MESH_BYTES = 64 * 1024 * 1024;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_TOKEN = /^[A-Za-z0-9_-]{43}$/;
// Read-only subset of the generated SessionRelay query contract. Excludes
// selection writes, previews, and the separately framed mesh APIs.
const READ_QUERIES = new Set([
  "getDocumentInfo", "getBodies", "getFeatures", "getFeature", "getParameters",
  "getDependencies", "getModelTree", "describeModel", "listRecentProjects",
  "listOpenableProjects", "getSelection", "findFaces", "findEdges", "findBodies",
  "getManipulators", "measureVolume", "measureArea", "measureMassProperties",
  "measureInterferences", "measureMinimumThickness", "getBoundingBox", "measureDistance",
  "measureAngle", "measureRadius", "measureDiameter", "validateDocument", "validateBody",
  "validateFeature", "validateReferences", "listCommands", "getCommandSchema", "getCapabilities",
  "getDatum", "getSketchProjection", "resolveSurfacePoint",
]);
const RESERVED_FIELDS = new Set([
  "protocolVersion", "requestId", "documentId", "type", "transactionId",
  "baseRevision", "isPreview",
]);
const PATH_FIELDS = new Set([
  "path", "filepath", "filePath", "outputPath", "destinationPath", "targetPath",
  "exportPath", "sourcePath", "savePath", "filename", "fileName", "outputFile",
  "targetFile", "file", "directory", "folder", "saveAs",
].map((field) => field.toLowerCase()));

interface RelaySocket {
  binaryType: string;
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "error", listener: () => void, options?: { once?: boolean }): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code: number }) => void, options?: { once?: boolean }): void;
}

interface RelayReply {
  requestId?: unknown;
  ok?: unknown;
  errorCode?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

interface RelayBody {
  bodyId: string;
  tip: string;
  history?: string[];
  visible?: boolean;
}

interface RelaySnapshot extends Snapshot {
  sessionId: string;
  bodies?: RelayBody[];
  tips?: string[];
}

interface MeshHeader {
  bodyId: string;
  byteLength: number;
  documentId: string;
  featureId: string;
  nativeRequestId: string;
  quality: number;
  revision: number;
  sessionId: string;
  tipId: string;
}

interface MeshExpectation {
  bodyId: string;
  documentId: string;
  featureId: string;
  quality: number;
  revision: number;
  sessionId: string;
}

interface PendingRequest {
  requestId: string;
  method: string;
  kind: "control" | "mesh";
  resolve: (value: CoreResponse | MeshData) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  meshExpectation?: MeshExpectation;
  meshHeader?: MeshHeader;
}

interface ActiveTransaction {
  id: string;
  baseRevision: number;
  state: "opening" | "open" | "closing";
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function safeRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isPrivateIPv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}

function isAssignedPrivateIPv4(address: string): boolean {
  return Object.values(networkInterfaces()).some((entries) => entries?.some((entry) =>
    !entry.internal && entry.family === "IPv4" &&
    entry.address === address && isPrivateIPv4(entry.address)));
}

function validateUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CoreError("BAD_RELAY_URL", "relay URL must be an absolute ws or wss URL");
  }
  if ((url.protocol !== "ws:" && url.protocol !== "wss:") || !url.host ||
      url.username || url.password || /[?#]/.test(raw)) {
    throw new CoreError("BAD_RELAY_URL", "relay URL must not contain credentials, query, or fragment");
  }
  if (url.protocol === "ws:") {
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const loopback = host === "localhost" || host === "::1" ||
      (isIP(host) === 4 && Number(host.split(".")[0]) === 127);
    if (!loopback && !isAssignedPrivateIPv4(host)) {
      throw new CoreError("BAD_RELAY_URL", "ws requires loopback or an assigned private IPv4 interface; use wss elsewhere");
    }
  }
  return url.href;
}

function hasPathField(value: unknown): boolean {
  const obj = record(value);
  if (!obj) return Array.isArray(value) && value.some(hasPathField);
  return Object.entries(obj).some(([key, child]) => PATH_FIELDS.has(key.toLowerCase()) || hasPathField(child));
}

function responseRevision(response: CoreResponse): number | undefined {
  if (safeRevision(response.revision)) return response.revision;
  const result = record(response.result);
  return safeRevision(result?.["revision"]) ? result["revision"] : undefined;
}

function parseMeshHeader(value: unknown): MeshHeader | null {
  const item = record(value);
  if (!item || typeof item["bodyId"] !== "string" || typeof item["documentId"] !== "string" ||
      typeof item["featureId"] !== "string" || typeof item["nativeRequestId"] !== "string" ||
      typeof item["sessionId"] !== "string" || typeof item["tipId"] !== "string" ||
      !Number.isSafeInteger(item["byteLength"]) || (item["byteLength"] as number) < 8 ||
      (item["byteLength"] as number) > MAX_MESH_BYTES || !Number.isInteger(item["quality"]) ||
      !safeRevision(item["revision"])) return null;
  return item as unknown as MeshHeader;
}

/** Authenticated connection to the Desktop SessionRelay. */
export class RelayTransport {
  private readonly url: string;
  private socket: RelaySocket | null = null;
  private state: "new" | "connecting" | "authenticated" | "closing" | "closed" = "new";
  private sessionId: string | null = null;
  private documentId: string | null = null;
  private sessionToken: string | null = null;
  private revision = 0;
  private transaction: ActiveTransaction | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly pendingMeshes = new Map<string, PendingRequest>();
  private inbound = Promise.resolve();

  constructor(private readonly options: RelayOptions) {
    this.url = validateUrl(options.url);
    if (!options.deviceId.trim() || !options.credential) {
      throw new CoreError("BAD_PARAMS", "deviceId and credential are required");
    }
  }

  async start(): Promise<Snapshot> {
    if (this.state !== "new") throw new CoreError("ALREADY_STARTED", "relay transport can be started only once");
    this.state = "connecting";
    try {
      const Socket = (globalThis as typeof globalThis & { WebSocket?: new (url: string) => RelaySocket }).WebSocket;
      if (!Socket) throw new CoreError("WEBSOCKET_UNAVAILABLE", "Node.js global WebSocket is required (Node 22 or newer)");
      const socket = new Socket(this.url);
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      socket.addEventListener("message", (event) => {
        this.inbound = this.inbound.then(() => this.receive(event.data)).catch((error: unknown) => {
          this.failConnection(error instanceof Error ? error : new CoreError("BAD_RELAY_RESPONSE", "invalid relay frame"));
        });
      });
      socket.addEventListener("error", () => this.failConnection(new CoreError("TRANSPORT_ERROR", "relay WebSocket failed")));
      socket.addEventListener("close", (event) => {
        if (this.state !== "closed") this.failConnection(new CoreError("TRANSPORT_CLOSED", `relay connection closed (${event.code})`), false);
      });
      await this.waitForOpen(socket);

      const authentication = await this.sendControl("authenticate", {
        deviceId: this.options.deviceId,
        credential: this.options.credential,
      });
      const token = authentication["sessionToken"];
      if (authentication["deviceId"] !== this.options.deviceId || typeof token !== "string" || !SESSION_TOKEN.test(token)) {
        throw new CoreError("UNAUTHORIZED", "relay did not issue a session token for this device");
      }
      this.sessionToken = token;
      const hello = await this.sendControl("hello", {
        deviceId: this.options.deviceId,
        token,
        protocolVersion: CONTROL_VERSION,
        clientType: "agent",
        clientName: "Kreoda agent",
        capabilities: ["binary-mesh-v1"],
      });
      const sid = hello["sessionId"];
      const doc = hello["documentId"];
      const helloRevision = hello["revision"];
      if (typeof sid !== "string" || !SESSION_ID.test(sid) || typeof doc !== "string" || !doc.trim() || !safeRevision(helloRevision)) {
        throw new CoreError("BAD_HELLO", "authenticated relay hello omitted valid session identity");
      }
      this.sessionId = sid.toLowerCase();
      this.documentId = doc;
      this.revision = helloRevision;
      const snapshot = await this.fetchSnapshot();
      if (snapshot.revision < helloRevision) {
        throw new CoreError("NEED_FULL_SNAPSHOT", "snapshot predates authenticated relay hello");
      }
      this.state = "authenticated";
      return snapshot;
    } catch (error) {
      this.failConnection(error instanceof Error ? error : new CoreError("RELAY_FAILED", "relay start failed"));
      throw error;
    }
  }

  async snapshot(transactionId?: string): Promise<Snapshot> {
    this.assertAuthenticated();
    this.assertTransactionOwner(transactionId);
    return this.fetchSnapshot();
  }

  async request(type: number, fields: Record<string, unknown> = {}, transactionId?: string): Promise<CoreResponse> {
    this.assertAuthenticated();
    if (!Number.isSafeInteger(type) || !record(fields)) throw new CoreError("BAD_PARAMS", "command type and fields are invalid");
    const fieldTransactionId = typeof fields["transactionId"] === "string" ? fields["transactionId"] : undefined;
    if (fieldTransactionId && transactionId && fieldTransactionId !== transactionId) {
      throw new CoreError("BAD_PARAMS", "transaction id conflicts with command fields");
    }
    const txId = transactionId ?? fieldTransactionId;

    if (type === COMMAND.BeginTransaction) return this.beginTransaction(txId);
    if (type === COMMAND.CommitTransaction) return this.finishTransaction("txnCommit", txId);
    if (type === COMMAND.RollbackTransaction) return this.finishTransaction("txnRollback", txId);
    if (type === COMMAND.RequestSnapshot) {
      if (Object.keys(fields).length) throw new CoreError("BAD_PARAMS", "snapshot accepts no fields");
      this.assertTransactionOwner(txId);
      const snap = await this.fetchSnapshot();
      return { protocolVersion: CONTROL_VERSION, requestId: randomUUID(), status: "ok", ...snap, sessionId: this.sessionId! };
    }
    if (type === COMMAND.RequestSessionQuery) return this.query(fields, txId);
    if (type === COMMAND.RequestMesh) throw new CoreError("BAD_PARAMS", "use mesh(featureId, lod) for binary mesh requests");
    if (type === COMMAND.CreateDocument || type === COMMAND.OpenDocument || type === COMMAND.SaveDocument || hasPathField(fields)) {
      throw new CoreError("PERMISSION_DENIED", "remote new/open/save and native path operations are disabled");
    }
    for (const key of Object.keys(fields)) if (RESERVED_FIELDS.has(key)) {
      throw new CoreError("BAD_PARAMS", `invoke fields cannot override ${key}`);
    }
    this.assertTransactionOwner(txId);
    const params: Record<string, unknown> = {
      type,
      fields,
      documentId: this.documentId!,
      baseRevision: this.transaction?.baseRevision ?? this.revision,
      ...(txId ? { transactionId: txId } : {}),
    };
    return this.sendControl("invoke", params);
  }

  async mesh(featureId: string, lod = 2, transactionId?: string): Promise<MeshData> {
    this.assertAuthenticated();
    if (!featureId || !Number.isInteger(lod) || lod < 0 || lod > 2) throw new CoreError("BAD_PARAMS", "mesh requires a feature id and LOD 0, 1, or 2");
    this.assertTransactionOwner(transactionId);
    const snapshot = await this.fetchSnapshot();
    const body = this.findBody(snapshot, featureId);
    const expectation: MeshExpectation = {
      bodyId: body.bodyId,
      documentId: this.documentId!,
      featureId,
      quality: lod,
      revision: this.revision,
      sessionId: this.sessionId!,
    };
    return this.sendMesh({
      bodyId: expectation.bodyId,
      documentId: expectation.documentId,
      expectedRevision: expectation.revision,
      quality: expectation.quality,
    }, expectation);
  }

  async close(): Promise<void> {
    if (this.state === "closed") return;
    this.state = "closing";
    this.rejectAll(new CoreError("TRANSPORT_CLOSED", "relay transport closed by client"));
    const socket = this.socket;
    if (!socket || socket.readyState >= 2) {
      this.state = "closed";
      this.socket = null;
      this.transaction = null;
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
      socket.addEventListener("close", () => {
        clearTimeout(timer);
        resolve();
      });
      try { socket.close(1000, "client closed"); }
      catch { clearTimeout(timer); resolve(); }
    });
    this.state = "closed";
    this.socket = null;
    this.transaction = null;
  }

  private async waitForOpen(socket: RelaySocket): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new CoreError("CONNECT_TIMEOUT", "relay connection timed out")), CONNECT_TIMEOUT_MS);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new CoreError("TRANSPORT_ERROR", "relay WebSocket failed")); }, { once: true });
      socket.addEventListener("close", (event) => { clearTimeout(timer); reject(new CoreError("TRANSPORT_CLOSED", `relay connection closed (${event.code})`)); }, { once: true });
    });
  }

  private assertAuthenticated(): void {
    if (this.state !== "authenticated" || !this.socket || this.socket.readyState !== 1 ||
        !this.sessionId || !this.documentId) throw new CoreError("NOT_AUTHED", "relay transport is not authenticated");
  }

  private async fetchSnapshot(): Promise<RelaySnapshot> {
    const response = await this.sendControl("snapshot", { documentId: this.documentId! });
    const documentId = response["documentId"];
    const sessionId = response["sessionId"];
    const revision = response["revision"];
    if (documentId !== this.documentId || typeof sessionId !== "string" || sessionId.toLowerCase() !== this.sessionId ||
        !safeRevision(revision) || revision < this.revision || !Array.isArray(response["features"]) ||
        !Array.isArray(response["sketches"]) || !Array.isArray(response["datums"])) {
      throw new CoreError("NEED_FULL_SNAPSHOT", "relay snapshot does not match authenticated session lineage", response);
    }
    this.revision = revision;
    return response as unknown as RelaySnapshot;
  }

  private async query(fields: Record<string, unknown>, transactionId?: string): Promise<CoreResponse> {
    this.assertTransactionOwner(transactionId);
    if (Object.keys(fields).some((key) => key !== "method" && key !== "params")) {
      throw new CoreError("BAD_PARAMS", "session query accepts only method and params");
    }
    const method = fields["method"];
    if (typeof method !== "string" || !READ_QUERIES.has(method)) {
      throw new CoreError("PERMISSION_DENIED", "query is not in the read-only SessionRelay allowlist");
    }
    const rawParams = fields["params"] === undefined ? {} : record(fields["params"]);
    if (!rawParams) throw new CoreError("BAD_PARAMS", "query params must be an object");
    if (rawParams["documentId"] !== undefined && rawParams["documentId"] !== this.documentId) {
      throw new CoreError("NEED_FULL_SNAPSHOT", "query belongs to another document");
    }
    // The pinned sessionId fences active document lineage. Keep method params
    // exact: listRecentProjects/listOpenableProjects reject extra documentId.
    return this.sendControl(method, rawParams);
  }

  private async beginTransaction(transactionId?: string): Promise<CoreResponse> {
    if (!transactionId) throw new CoreError("BAD_PARAMS", "transactionId is required");
    if (this.transaction) throw new CoreError("TRANSACTION_BUSY", `transaction ${this.transaction.id} is already open`);
    const tx: ActiveTransaction = { id: transactionId, baseRevision: this.revision, state: "opening" };
    this.transaction = tx;
    try {
      const response = await this.sendControl("txnBegin", { transactionId, documentId: this.documentId });
      // txnBegin has no baseRevision parameter. Its success reply reports the
      // baseline captured inside the relay queue; if omitted, read that
      // baseline while transaction ownership is already reserved.
      let begunRevision = responseRevision(response);
      if (begunRevision === undefined) {
        try { begunRevision = (await this.fetchSnapshot()).revision; }
        catch (error) {
          try {
            const rollback = await this.sendControl("txnRollback", { transactionId, documentId: this.documentId });
            this.transaction = null;
            const revision = responseRevision(rollback);
            if (revision !== undefined) this.revision = revision;
          } catch {
            const unknown = new CoreError("TRANSACTION_STATE_UNKNOWN", "transaction baseline was unavailable and rollback could not be confirmed");
            this.failConnection(unknown);
            throw unknown;
          }
          this.failConnection(error instanceof Error ? error : new CoreError("NEED_FULL_SNAPSHOT", "transaction baseline snapshot failed"));
          throw error;
        }
      }
      if (begunRevision !== undefined) this.revision = begunRevision;
      if (begunRevision !== undefined && begunRevision !== tx.baseRevision) {
        try {
          const rollback = await this.sendControl("txnRollback", { transactionId, documentId: this.documentId });
          this.revision = responseRevision(rollback) ?? begunRevision;
          this.transaction = null;
        } catch {
          const unknown = new CoreError("TRANSACTION_STATE_UNKNOWN", "transaction base changed and rollback could not be confirmed");
          this.failConnection(unknown);
          throw unknown;
        }
        throw new CoreError("NEED_FULL_SNAPSHOT", "model revision changed before transaction began", {
          ...response, status: "error", errorCode: "NEED_FULL_SNAPSHOT",
          errorMessage: "model revision changed before transaction began",
        });
      }
      tx.state = "open";
      return response;
    } catch (error) {
      if (this.transaction === tx && tx.state === "opening") this.transaction = null;
      throw error;
    }
  }

  private async finishTransaction(method: "txnCommit" | "txnRollback", transactionId?: string): Promise<CoreResponse> {
    const tx = this.transaction;
    if (!tx || !transactionId || tx.id !== transactionId) {
      throw new CoreError(tx ? "TRANSACTION_BUSY" : "NO_TRANSACTION", tx ? `transaction ${tx.id} belongs to another request` : "no matching transaction");
    }
    if (tx.state !== "open") throw new CoreError("TRANSACTION_BUSY", `transaction ${tx.id} is ${tx.state}`);
    tx.state = "closing";
    try {
      const response = await this.sendControl(method, { transactionId, documentId: this.documentId });
      this.transaction = null;
      const revision = responseRevision(response);
      if (revision !== undefined) {
        // A completed rollback can legitimately move back from a staged snapshot revision.
        this.revision = revision;
      } else {
        this.revision = tx.baseRevision;
        try {
          const snapshot = await this.fetchSnapshot();
          response["revision"] = snapshot.revision;
        } catch (error) {
          this.failConnection(new CoreError("NEED_FULL_SNAPSHOT", "completed transaction revision could not be confirmed"));
          throw error;
        }
      }
      return response;
    } catch (error) {
      if (this.transaction === tx) {
        const terminal = error instanceof CoreError &&
          (error.code === "NO_TRANSACTION" || error.code === "TRANSACTION_TAINTED");
        if (terminal) {
          this.transaction = null;
          const revision = error.response ? responseRevision(error.response) : undefined;
          if (revision !== undefined) this.revision = revision;
          else {
            this.revision = tx.baseRevision;
            try { await this.fetchSnapshot(); }
            catch (snapshotError) {
              this.failConnection(new CoreError("NEED_FULL_SNAPSHOT", "terminal transaction result could not be reconciled"));
              throw snapshotError;
            }
          }
        } else if (this.state === "authenticated") tx.state = "open";
      }
      throw error;
    }
  }

  private assertTransactionOwner(transactionId?: string): void {
    const tx = this.transaction;
    if (!tx) {
      if (transactionId) throw new CoreError("NO_TRANSACTION", `transaction ${transactionId} is not open`);
      return;
    }
    if (tx.state !== "open") throw new CoreError("TRANSACTION_BUSY", `transaction ${tx.id} is ${tx.state}`);
    if (transactionId !== tx.id) throw new CoreError("TRANSACTION_BUSY", `transaction ${tx.id} belongs to another request`);
  }

  private findBody(snapshot: RelaySnapshot, featureId: string): RelayBody {
    const body = snapshot.bodies?.find((candidate) => candidate.tip === featureId);
    if (body && body.visible !== false && body.bodyId) return body;
    const feature = snapshot.features.find((candidate) => candidate.featureId === featureId);
    if (feature?.bodyId && feature.bodyTip && feature.bodyVisible !== false) {
      return { bodyId: feature.bodyId, tip: featureId, visible: true };
    }
    throw new CoreError("NOT_FOUND", "mesh feature is not a visible current body tip");
  }

  private sendControl(method: string, params: Record<string, unknown>, sessionId = this.sessionId): Promise<CoreResponse> {
    return this.sendRequest(method, params, sessionId, "control") as Promise<CoreResponse>;
  }

  private sendMesh(params: Record<string, unknown>, expectation: MeshExpectation): Promise<MeshData> {
    return this.sendRequest("requestMeshLOD", params, expectation.sessionId, "mesh", expectation) as Promise<MeshData>;
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    sessionId: string | null,
    kind: "control" | "mesh",
    meshExpectation?: MeshExpectation,
  ): Promise<CoreResponse | MeshData> {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1 || this.state === "closing" || this.state === "closed") {
      return Promise.reject(new CoreError("TRANSPORT_CLOSED", "relay connection is not open"));
    }
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failConnection(new CoreError("REQUEST_TIMEOUT", `${method} timed out; outcome unknown, request was not replayed`));
      }, REQUEST_TIMEOUT_MS);
      const pending: PendingRequest = {
        requestId,
        method,
        kind,
        resolve,
        reject,
        timer,
        ...(meshExpectation ? { meshExpectation } : {}),
      };
      this.pending.set(requestId, pending);
      try {
        socket.send(JSON.stringify({ requestId, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch {
        this.failConnection(new CoreError("TRANSPORT_ERROR", "could not send relay request"));
      }
    });
  }

  private async receive(data: unknown): Promise<void> {
    if (typeof data === "string") {
      this.receiveControl(data);
      return;
    }
    let bytes: Buffer | null = null;
    if (Buffer.isBuffer(data)) bytes = data;
    else if (data instanceof ArrayBuffer) bytes = Buffer.from(data);
    else if (ArrayBuffer.isView(data)) bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    else if (typeof data === "object" && data !== null && "arrayBuffer" in data && typeof data.arrayBuffer === "function") {
      bytes = Buffer.from(await (data as { arrayBuffer(): Promise<ArrayBuffer> }).arrayBuffer());
    }
    if (bytes) this.receiveMesh(bytes);
    else this.failConnection(new CoreError("BAD_RELAY_RESPONSE", "relay sent an unsupported WebSocket frame"));
  }

  private receiveControl(text: string): void {
    let message: RelayReply;
    try {
      const parsed: unknown = JSON.parse(text);
      const item = record(parsed);
      if (!item) throw new Error("object required");
      message = item as RelayReply;
    } catch {
      this.failConnection(new CoreError("BAD_RELAY_RESPONSE", "relay sent malformed control JSON"));
      return;
    }
    if (typeof message.requestId !== "string") return; // Relay events are deliberately not request replies.
    const pending = this.pending.get(message.requestId);
    if (!pending) return;
    if (typeof message.ok !== "boolean") {
      this.failConnection(new CoreError("BAD_RELAY_RESPONSE", "correlated relay reply omitted ok"));
      return;
    }
    const payload = { ...message } as Record<string, unknown>;
    delete payload["requestId"];
    delete payload["ok"];
    try {
      this.verifyLineage(payload);
      const result = record(payload["result"]);
      if (result && (typeof result["sessionId"] === "string" || typeof result["documentId"] === "string")) {
        this.verifyLineage(result);
      }
      const lineage = record(payload["lineage"]);
      if (lineage) this.verifyLineage(lineage);
    } catch (error) {
      this.failConnection(error instanceof Error ? error : new CoreError("NEED_FULL_SNAPSHOT", "relay response lineage changed"));
      return;
    }
    const response = this.toCoreResponse(message.requestId, payload, message.ok);
    if (!message.ok) {
      if (pending.method !== "hello") this.updateRevision(response);
      const code = typeof message.errorCode === "string" ? message.errorCode : "RELAY_ERROR";
      const detail = typeof message.error === "string" ? this.redact(message.error) : "relay request failed";
      this.settle(pending, undefined, new CoreError(code, detail, pending.method === "hello" ? undefined : response));
      return;
    }
    if (pending.kind === "mesh") {
      const header = parseMeshHeader(message["result"]);
      if (!header || !pending.meshExpectation || !this.matchesMeshHeader(header, pending.meshExpectation)) {
        this.failConnection(new CoreError("INVALID_MESH", "relay mesh header does not match request lineage"));
        return;
      }
      if (this.pendingMeshes.has(header.nativeRequestId)) {
        this.failConnection(new CoreError("INVALID_MESH", "relay reused a mesh request identity"));
        return;
      }
      pending.meshHeader = header;
      this.pendingMeshes.set(header.nativeRequestId, pending);
      return;
    }
    this.updateRevision(response);
    this.settle(pending, response);
  }

  private receiveMesh(bytes: Buffer): void {
    let mesh: MeshData;
    try {
      mesh = decodeMeshUpdate(bytes);
    } catch {
      this.failConnection(new CoreError("INVALID_MESH", "relay sent an invalid FlatBuffers mesh"));
      return;
    }
    const pending = this.pendingMeshes.get(mesh.requestId);
    const header = pending?.meshHeader;
    if (!pending || !header || !pending.meshExpectation) {
      this.failConnection(new CoreError("INVALID_MESH", "relay sent an uncorrelated binary mesh frame"));
      return;
    }
    const expected = pending.meshExpectation;
    if (bytes.byteLength !== header.byteLength || mesh.featureId !== header.featureId ||
        mesh.bodyId !== header.tipId || mesh.requestId !== header.nativeRequestId ||
        mesh.lod !== header.quality || mesh.revision !== BigInt(header.revision) ||
        header.revision !== expected.revision || header.documentId !== expected.documentId ||
        header.sessionId.toLowerCase() !== expected.sessionId || header.bodyId !== expected.bodyId ||
        header.featureId !== expected.featureId || header.tipId !== expected.featureId || header.quality !== expected.quality) {
      this.failConnection(new CoreError("INVALID_MESH", "relay mesh bytes do not match authenticated header"));
      return;
    }
    this.settle(pending, mesh);
  }

  private matchesMeshHeader(header: MeshHeader, expected: MeshExpectation): boolean {
    return header.sessionId.toLowerCase() === expected.sessionId &&
      header.documentId === expected.documentId && header.revision === expected.revision &&
      header.bodyId === expected.bodyId && header.featureId === expected.featureId &&
      header.tipId === expected.featureId && header.quality === expected.quality && !!header.nativeRequestId;
  }

  private verifyLineage(payload: Record<string, unknown>): void {
    if (this.sessionId && typeof payload["sessionId"] === "string" && payload["sessionId"].toLowerCase() !== this.sessionId) {
      throw new CoreError("NEED_FULL_SNAPSHOT", "relay response belongs to another session");
    }
    if (this.documentId && typeof payload["documentId"] === "string" && payload["documentId"] !== this.documentId) {
      throw new CoreError("NEED_FULL_SNAPSHOT", "relay response belongs to another document");
    }
  }

  private toCoreResponse(requestId: string, payload: Record<string, unknown>, ok: boolean): CoreResponse {
    const result = { ...payload };
    delete result["error"];
    return {
      ...result,
      protocolVersion: CONTROL_VERSION,
      requestId,
      status: ok ? (typeof payload["status"] === "string" ? payload["status"] : "ok") : "error",
      ...(!ok ? { errorMessage: typeof payload["error"] === "string" ? this.redact(payload["error"]) : "relay request failed" } : {}),
    } as CoreResponse;
  }

  private updateRevision(response: CoreResponse): void {
    if (this.transaction) return;
    const revision = responseRevision(response);
    if (revision !== undefined && revision >= this.revision) this.revision = revision;
  }

  private settle(pending: PendingRequest, value?: CoreResponse | MeshData, error?: Error): void {
    if (!this.pending.delete(pending.requestId)) return;
    clearTimeout(pending.timer);
    if (pending.meshHeader) this.pendingMeshes.delete(pending.meshHeader.nativeRequestId);
    if (error) pending.reject(error);
    else if (value) pending.resolve(value);
    else pending.reject(new CoreError("BAD_RELAY_RESPONSE", "relay reply contained no result"));
  }

  private rejectAll(error: Error): void {
    for (const pending of [...this.pending.values()]) this.settle(pending, undefined, error);
    this.pendingMeshes.clear();
  }

  private failConnection(error: Error, closeSocket = true): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.transaction = null;
    this.rejectAll(error);
    const socket = this.socket;
    if (closeSocket && socket && socket.readyState < 2) {
      try { socket.close(1011, "relay transport failed"); } catch { /* closed by peer */ }
    }
  }

  private redact(value: string): string {
    for (const secret of [this.options.credential, this.sessionToken]) {
      if (secret) value = value.split(secret).join("[redacted]");
    }
    return value;
  }
}
