import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { decodeMeshUpdate, type MeshData } from "./flatbuffers.js";
import type { RelayTransport } from "./relay.js";

export const COMMAND = {
  GetCoreInfo: 1,
  CreateDocument: 2,
  CreateBox: 3,
  CreateCylinder: 4,
  CreateSphere: 5,
  SetFeatureParameter: 6,
  DeleteFeature: 7,
  Undo: 8,
  Redo: 9,
  SaveDocument: 10,
  OpenDocument: 11,
  RequestMesh: 12,
  CreateSketch: 13,
  UpdateSketch: 14,
  CreateExtrude: 15,
  CreateRevolve: 16,
  RequestSketch: 17,
  PreviewSketch: 18,
  CreateBoolean: 19,
  CreateHole: 20,
  CreateFillet: 21,
  CreateChamfer: 22,
  RequestFaceInfo: 23,
  CreateInstance: 24,
  CreateHolePattern: 25,
  RequestSnapshot: 26,
  BeginTransaction: 27,
  CommitTransaction: 28,
  RollbackTransaction: 29,
  RequestSessionQuery: 30,
  CreateDatumPlane: 31,
  CreateDatumAxis: 32,
  CreateDatumPoint: 33,
  UpdateDatum: 34,
  RequestDatum: 35,
  SetSketchProjection: 36,
  RemoveSketchProjection: 37,
  RequestSketchProjection: 38,
  CreateSurfaceLoftSewnSolid: 39,
  DefineConfiguration: 40,
  ActivateConfiguration: 41,
  QueryConfigurations: 42,
  CreateOutwardFacePush: 43,
  SetBodyVisibility: 44,
  CreateInwardFacePocket: 45,
  CreateSurfaceFaceThicken: 46,
  DefineAssemblyConstraint: 47,
  CreateSurfaceExtrude: 48,
  CreateSurfaceRevolve: 49,
  CreateSurfaceLoft: 50,
  CreateSurfaceSew: 51,
  CreateSurfaceOffset: 52,
  CreateSurfaceSweep: 53,
  CreateSurfaceThicken: 54,
  CreateSurfaceTrim: 55,
  CreateSurfaceExtend: 56,
  CreateMoveFace: 57,
  CreateOffsetFace: 58,
  CreateDeleteFace: 59,
  CreateReplaceFace: 60,
  CreateShell: 61,
  CreateMirror: 62,
  CreateBodyPattern: 63,
  CreateCircularBodyPattern: 64,
  SetFeatureVisibility: 65,
  CreateThread: 66,
} as const;

export type CommandName = keyof typeof COMMAND;

export interface CoreResponse {
  protocolVersion: number;
  requestId: string;
  status: "ok" | "error" | "preview" | "warning" | string;
  errorCode?: string;
  errorMessage?: string;
  revision?: number;
  [key: string]: unknown;
}

export interface FeatureSummary {
  featureId: string;
  type: string;
  paramsMm: number[];
  dependsOn: string[];
  expressions: Record<string, string>;
  refExtra: string;
  hidden?: boolean;
  bodyId?: string;
  bodyVisible?: boolean;
  bodyTip?: boolean;
  geometryCurrent?: boolean;
  status?: string;
  volumeMm3?: number;
  error?: string;
  blockingSourceIds?: string[];
}

export interface BodySummary {
  bodyId: string;
  tipFeatureId: string;
  visible: boolean;
  history: FeatureSummary[];
}

export interface SketchSummary {
  featureId: string;
  type: "Sketch";
  planeKind: string;
  points: number;
  lines: number;
  circles: number;
  constraints: number;
  supportRef: string;
  plane: {
    origin: [number, number, number];
    xAxis: [number, number, number];
    yAxis: [number, number, number];
    normal: [number, number, number];
  };
  geometryCurrent?: boolean;
  status?: string;
  projectGroups?: number;
}

export interface Snapshot {
  documentId: string;
  revision: number;
  features: FeatureSummary[];
  sketches: SketchSummary[];
  datums: unknown[];
  undoCount?: number;
  redoCount?: number;
}

export class CoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly response?: CoreResponse,
  ) {
    super(`${code}: ${message}`);
    this.name = "CoreError";
  }
}

interface Pending {
  resolve: (payload: Buffer) => void;
  reject: (error: Error) => void;
}

interface ActiveTransaction {
  id: string;
  state: "open" | "ending" | "unknown";
  users: number;
}

/**
 * One authoritative Kreoda document. Every headless client (CLI, MCP,
 * autonomous agent, previews) goes through this class; no second CAD model
 * exists in TypeScript. Mutation methods are serialized, one at a time.
 */
export class CoreSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private chunks: Buffer[] = [];
  private inflight: Pending[] = [];
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly transactionOwner = new AsyncLocalStorage<string>();
  private activeTx: ActiveTransaction | null = null;
  private rolledBackTransaction: string | null = null;
  private closed = false;
  private stderrTail: string[] = [];
  documentId: string;

  constructor(
    readonly binary: string,
    documentId = "headless",
    private readonly relay?: RelayTransport,
  ) {
    this.documentId = documentId;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get transactionId(): string | null {
    return this.activeTx?.id ?? null;
  }

  get transactionState(): "open" | "unknown" | null {
    if (!this.activeTx) return null;
    return this.activeTx.state === "unknown" ? "unknown" : "open";
  }

  hasTransaction(id: string): boolean {
    return this.activeTx?.id === id;
  }

  hasConfirmedRollback(id: string): boolean {
    return this.rolledBackTransaction === id;
  }

  async start(path?: string): Promise<Snapshot> {
    if (this.relay) {
      if (path) throw new CoreError("PERMISSION_DENIED", "Desktop owns the live project");
      const snapshot = await this.relay.start();
      this.documentId = snapshot.documentId;
      return snapshot;
    }
    if (this.child) throw new Error("core session already started");
    this.child = spawn(this.binary, [], {
      cwd: dirname(this.binary),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (!text) return;
      this.stderrTail.push(text);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
    this.child.on("error", (error) => this.failAll(error));
    this.child.on("exit", (code) => {
      this.closed = true;
      this.failAll(new Error(`kreoda-core exited (${code ?? "signal"}). ${this.stderrTail.join(" ")}`.trim()));
    });
    const info = await this.rawRequest(COMMAND.GetCoreInfo, {});
    if (info.status !== "ok") throw new CoreError("CORE_UNAVAILABLE", JSON.stringify(info));
    if (path && existsSync(path)) {
      const opened = await this.rawRequest(COMMAND.OpenDocument, { path });
      if (opened.status !== "ok") throw new CoreError(String(opened.errorCode ?? "OPEN_FAILED"), String(opened.errorMessage ?? "open failed"), opened);
      if (typeof opened["kmlStateJson"] === "string") this.openedKmlStateJson = opened["kmlStateJson"];
    } else {
      const created = await this.rawRequest(COMMAND.CreateDocument, {});
      if (created.status !== "ok") throw new CoreError("CREATE_DOCUMENT_FAILED", String(created.errorMessage ?? "create failed"), created);
    }
    return this.snapshot();
  }

  async snapshot(): Promise<Snapshot> {
    const r = await this.command(COMMAND.RequestSnapshot, {});
    return { ...(r as unknown as Snapshot), documentId: (r["documentId"] as string) ?? this.documentId };
  }

  withTransactionOwner<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const tx = this.requireTransaction(id);
    return this.runOwned(tx, fn);
  }

  transaction<T>(name: string, fn: () => Promise<T>, owner?: string): Promise<T> {
    const current = this.activeTx;
    if (current) {
      if (current.state !== "open") return Promise.reject(this.transactionUnavailableError(current));
      if (!owner || owner !== current.id) return Promise.reject(new CoreError("TRANSACTION_BUSY", `transaction ${current.id} belongs to another request`));
      return this.runOwned(current, fn).catch(async (error) => {
        if (this.activeTx === current && current.state === "open") await this.rollbackAfterFailure(current);
        throw error;
      });
    }
    if (owner) return Promise.reject(new CoreError("NO_TRANSACTION", `transaction ${owner} is not open`));
    return this.serial(async () => {
      if (this.activeTx) throw this.transactionUnavailableError(this.activeTx);
      const tid = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128) || "tx";
      let tx: ActiveTransaction | null = null;
      try {
        tx = (await this.beginNativeTransaction(tid)).tx;
        const value = await this.runOwned(tx, fn);
        await this.commitNativeTransaction(tx);
        return value;
      } catch (error) {
        if (tx) await this.rollbackAfterFailure(tx);
        else {
          const pending = this.activeTransaction(tid);
          if (pending) await this.rollbackAfterFailure(pending);
        }
        throw error;
      }
    });
  }

  async beginTransaction(id: string, beforeBegin?: (snapshot: Snapshot) => void): Promise<CoreResponse> {
    if (!id) throw new CoreError("BAD_PARAMS", "transaction id is required");
    return this.serial(async () => {
      if (this.activeTx) throw this.transactionUnavailableError(this.activeTx);
      if (beforeBegin) beforeBegin(await this.snapshotInQueue());
      try {
        return (await this.beginNativeTransaction(id)).response;
      } catch (error) {
        const pending = this.activeTransaction(id);
        if (pending) await this.rollbackAfterFailure(pending);
        throw error;
      }
    });
  }

  async commitTransaction(id: string): Promise<CoreResponse> {
    const tx = this.requireTransaction(id);
    if (tx.state === "ending") throw new CoreError("TRANSACTION_BUSY", `transaction ${id} is already ending`);
    if (tx.state !== "open") throw this.unknownTransactionError(tx);
    if (tx.users > 0) throw new CoreError("TRANSACTION_BUSY", `transaction ${id} still has an active request`);
    return this.commitNativeTransaction(tx);
  }

  async rollbackTransaction(id: string): Promise<CoreResponse> {
    const tx = this.requireTransaction(id);
    if (tx.state === "ending") throw new CoreError("TRANSACTION_BUSY", `transaction ${id} is already ending`);
    if (tx.users > 0) throw new CoreError("TRANSACTION_BUSY", `transaction ${id} still has an active request`);
    return this.rollbackNativeTransaction(tx);
  }

  /** Raw typed command. Only the transaction owner may issue commands while open. */
  command(type: number, body: Record<string, unknown> = {}, opts: { transactionId?: string } = {}): Promise<CoreResponse> {
    const owner = opts.transactionId ?? this.transactionOwner.getStore();
    const exec = async (): Promise<CoreResponse> => {
      const tx = this.activeTx;
      if (tx) {
        if (tx.state !== "open") throw this.transactionUnavailableError(tx);
        if (owner !== tx.id) throw new CoreError("TRANSACTION_BUSY", `transaction ${tx.id} belongs to another request`);
      } else if (owner) {
        throw new CoreError("NO_TRANSACTION", `transaction ${owner} is not open`);
      }
      if (tx) tx.users++;
      try {
        const payload = await this.rawRequest(type, body, tx ? { transactionId: tx.id } : {});
        if (payload.status === "error") {
          const error = this.responseError(payload, "CORE_ERROR");
          if (payload.errorCode === "NO_TRANSACTION" && tx && this.activeTx === tx) {
            this.activeTx = null;
            this.rolledBackTransaction = tx.id;
          }
          throw error;
        }
        return payload;
      } finally {
        if (tx) tx.users--;
      }
    };
    if (this.activeTx) {
      if (this.activeTx.state !== "open") return Promise.reject(this.transactionUnavailableError(this.activeTx));
      if (owner !== this.activeTx.id) return Promise.reject(new CoreError("TRANSACTION_BUSY", `transaction ${this.activeTx.id} belongs to another request`));
      return exec();
    }
    return this.serial(exec);
  }

  /** Mesh request returns the decoded derived tessellation. */
  async mesh(featureId: string, lod = 2): Promise<MeshData> {
    const owner = this.transactionOwner.getStore();
    const exec = async (): Promise<MeshData> => {
      const tx = this.activeTx;
      if (tx) {
        if (tx.state !== "open") throw this.transactionUnavailableError(tx);
        if (owner !== tx.id) throw new CoreError("TRANSACTION_BUSY", `transaction ${tx.id} belongs to another request`);
      } else if (owner) {
        throw new CoreError("NO_TRANSACTION", `transaction ${owner} is not open`);
      }
      if (tx) tx.users++;
      try {
        if (this.relay) {
          try {
            return await this.relay.mesh(featureId, lod, tx?.id);
          } catch (error) {
            if (error instanceof CoreError && error.response?.errorCode === "NO_TRANSACTION" && tx && this.activeTx === tx) {
              this.activeTx = null;
              this.rolledBackTransaction = tx.id;
            }
            throw error;
          }
        }
        const payload = await this.rawBytes(COMMAND.RequestMesh, { featureId, lod }, tx ? { transactionId: tx.id } : {});
        try {
          return decodeMeshUpdate(payload);
        } catch (error) {
          const detail = payload.toString("utf8");
          let response: CoreResponse | null = null;
          try {
            response = JSON.parse(detail) as CoreResponse;
          } catch {
            // Mesh data is binary unless the core returned a JSON error envelope.
          }
          if (response?.status === "error") {
            if (response.errorCode === "NO_TRANSACTION" && tx && this.activeTx === tx) {
              this.activeTx = null;
              this.rolledBackTransaction = tx.id;
            }
            throw this.responseError(response, "MESH_FAILED");
          }
          throw new CoreError("MESH_DECODE_FAILED", `${(error as Error).message} ${detail}`.trim());
        }
      } finally {
        if (tx) tx.users--;
      }
    };
    if (this.activeTx) {
      if (this.activeTx.state !== "open") throw this.transactionUnavailableError(this.activeTx);
      if (owner !== this.activeTx.id) throw new CoreError("TRANSACTION_BUSY", `transaction ${this.activeTx.id} belongs to another request`);
      return exec();
    }
    return this.serial(exec);
  }

  async query<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const r = await this.command(COMMAND.RequestSessionQuery, { method, params });
    return r["result"] as T;
  }

  openedKmlStateJson?: string;

  async save(path: string, kmlStateJson?: string): Promise<void> {
    const r = await this.command(COMMAND.SaveDocument, { path, ...(kmlStateJson !== undefined ? { kmlStateJson } : {}) });
    if (r.status !== "ok") throw new CoreError("SAVE_FAILED", String(r.errorMessage));
  }

  async faceInfo(featureId: string, faceRole: string): Promise<{
    featureId: string;
    role: string;
    originMm: [number, number, number];
    xAxis: [number, number, number];
    yAxis: [number, number, number];
    normal: [number, number, number];
  }> {
    const r = await this.command(COMMAND.RequestFaceInfo, { featureId, faceRole });
    return r as never;
  }

  async close(): Promise<void> {
    await this.queue;
    if (this.relay) {
      if (this.activeTx?.state === "open" && this.activeTx.users === 0) await this.rollbackTransaction(this.activeTx.id).catch(() => undefined);
      await this.relay.close();
      return;
    }
    if (!this.child) return;
    if (this.activeTx?.state === "open" && this.activeTx.users === 0) await this.rollbackTransaction(this.activeTx.id).catch(() => undefined);
    const child = this.child;
    this.child = null;
    child.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private send(type: number, body: Record<string, unknown>, transactionId?: string): Promise<Buffer> {
    if (!this.child || this.closed) return Promise.reject(new Error("core session is not running"));
    const request = {
      protocolVersion: 1,
      requestId: `r${++this.seq}`,
      documentId: this.documentId,
      type,
      ...(transactionId ? { transactionId } : {}),
      ...body,
    };
    const payload = Buffer.from(JSON.stringify(request), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    return new Promise<Buffer>((resolve, reject) => {
      this.inflight.push({ resolve, reject });
      this.child!.stdin.write(Buffer.concat([header, payload]));
    });
  }

  private async rawBytes(type: number, body: Record<string, unknown>, opts: { transactionId?: string } = {}): Promise<Buffer> {
    return this.send(type, body, opts.transactionId);
  }

  private async rawRequest(type: number, body: Record<string, unknown>, opts: { transactionId?: string } = {}): Promise<CoreResponse> {
    if (this.relay) {
      try {
        return await this.relay.request(type, body, opts.transactionId);
      } catch (error) {
        if (error instanceof CoreError && error.response?.status === "error") return error.response;
        throw error;
      }
    }
    const payload = await this.send(type, body, opts.transactionId);
    try {
      return JSON.parse(payload.toString("utf8")) as CoreResponse;
    } catch {
      throw new CoreError("BAD_CORE_RESPONSE", payload.toString("utf8").slice(0, 400));
    }
  }

  private requireTransaction(id: string): ActiveTransaction {
    const tx = this.activeTx;
    if (!tx || tx.id !== id) throw new CoreError("NO_TRANSACTION", `transaction ${id} is not open`);
    return tx;
  }

  private activeTransaction(id: string): ActiveTransaction | null {
    const tx = this.activeTx;
    return tx?.id === id ? tx : null;
  }

  private async beginNativeTransaction(id: string): Promise<{ tx: ActiveTransaction; response: CoreResponse }> {
    const tx: ActiveTransaction = { id, state: "unknown", users: 0 };
    this.activeTx = tx;
    this.rolledBackTransaction = null;
    let response: CoreResponse;
    try {
      response = await this.rawRequest(COMMAND.BeginTransaction, { transactionId: id });
    } catch (error) {
      this.markUnknown(tx, error);
      throw error;
    }
    if (response.status !== "ok") {
      const error = this.responseError(response, "BEGIN_FAILED");
      if (response.errorCode !== "TRANSACTION_BUSY" || this.relay) this.activeTx = null;
      else this.markUnknown(tx, error);
      throw error;
    }
    tx.state = "open";
    return { tx, response };
  }

  private async commitNativeTransaction(tx: ActiveTransaction): Promise<CoreResponse> {
    if (this.activeTx !== tx) throw new CoreError("NO_TRANSACTION", `transaction ${tx.id} is not open`);
    if (tx.state === "ending") throw new CoreError("TRANSACTION_BUSY", `transaction ${tx.id} is already ending`);
    if (tx.state !== "open") throw this.unknownTransactionError(tx);
    if (tx.users > 0) throw new CoreError("TRANSACTION_BUSY", `transaction ${tx.id} still has an active request`);
    tx.state = "ending";
    let response: CoreResponse;
    try {
      response = await this.rawRequest(COMMAND.CommitTransaction, { transactionId: tx.id });
    } catch (error) {
      if (this.activeTx === tx) this.markUnknown(tx, error);
      throw error;
    }
    if (response.status !== "ok") {
      const error = this.responseError(response, "COMMIT_FAILED");
      if (response.errorCode === "NO_TRANSACTION" || response.errorCode === "TRANSACTION_TAINTED") {
        if (this.activeTx === tx) this.activeTx = null;
        this.rolledBackTransaction = tx.id;
        throw error;
      }
      throw this.markUnknown(tx, error);
    }
    if (this.activeTx === tx) this.activeTx = null;
    return response;
  }

  private async rollbackNativeTransaction(tx: ActiveTransaction): Promise<CoreResponse> {
    if (this.activeTx !== tx) throw new CoreError("NO_TRANSACTION", `transaction ${tx.id} is not open`);
    if (tx.state === "ending") throw new CoreError("TRANSACTION_BUSY", `transaction ${tx.id} is already ending`);
    const wasOpen = tx.state === "open";
    tx.state = "ending";
    let response: CoreResponse;
    try {
      response = await this.rawRequest(COMMAND.RollbackTransaction, { transactionId: tx.id });
    } catch (error) {
      if (this.activeTx === tx) this.markUnknown(tx, error);
      throw error;
    }
    if (response.status !== "ok") {
      const error = this.responseError(response, "ROLLBACK_FAILED");
      if (response.errorCode === "NO_TRANSACTION" && wasOpen) {
        if (this.activeTx === tx) this.activeTx = null;
        this.rolledBackTransaction = tx.id;
        return response;
      }
      throw this.markUnknown(tx, error);
    }
    if (this.activeTx === tx) this.activeTx = null;
    this.rolledBackTransaction = tx.id;
    return response;
  }

  private async runOwned<T>(tx: ActiveTransaction, fn: () => Promise<T>): Promise<T> {
    if (this.activeTx !== tx) return Promise.reject(new CoreError("NO_TRANSACTION", `transaction ${tx.id} is not open`));
    if (tx.state !== "open") return Promise.reject(this.transactionUnavailableError(tx));
    tx.users++;
    try {
      return await this.transactionOwner.run(tx.id, fn);
    } finally {
      tx.users--;
    }
  }

  private async rollbackAfterFailure(tx: ActiveTransaction): Promise<void> {
    if (this.activeTx !== tx || this.closed || (!this.child && !this.relay)) return;
    try {
      await this.rollbackNativeTransaction(tx);
    } catch (error) {
      this.markUnknown(tx, error);
    }
  }

  private responseError(response: CoreResponse, fallback: string): CoreError {
    return new CoreError(String(response.errorCode ?? fallback), String(response.errorMessage ?? `${fallback.toLowerCase()} failed`), response);
  }

  private markUnknown(tx: ActiveTransaction, error: unknown): CoreError {
    tx.state = "unknown";
    return error instanceof CoreError ? error : new CoreError("TRANSACTION_STATE_UNKNOWN", String(error));
  }

  private unknownTransactionError(tx: ActiveTransaction): CoreError {
    return new CoreError("TRANSACTION_STATE_UNKNOWN", `transaction ${tx.id} state is unknown; restart the workspace to reconcile it`);
  }

  private transactionUnavailableError(tx: ActiveTransaction): CoreError {
    return tx.state === "unknown"
      ? this.unknownTransactionError(tx)
      : new CoreError("TRANSACTION_BUSY", `transaction ${tx.id} is busy`);
  }

  private async snapshotInQueue(): Promise<Snapshot> {
    const r = await this.rawRequest(COMMAND.RequestSnapshot, {});
    if (r.status !== "ok") throw this.responseError(r, "SNAPSHOT_FAILED");
    return { ...(r as unknown as Snapshot), documentId: (r["documentId"] as string) ?? this.documentId };
  }

  private onData(chunk: Buffer): void {
    this.chunks.push(chunk);
    let all = Buffer.concat(this.chunks);
    while (all.length >= 4) {
      const len = all.readUInt32LE(0);
      if (len > 256 * 1024 * 1024) {
        this.failAll(new Error(`core frame too large: ${len}`));
        return;
      }
      if (all.length < 4 + len) break;
      const payload = all.subarray(4, 4 + len);
      all = all.subarray(4 + len);
      const waiter = this.inflight.shift();
      if (waiter) waiter.resolve(Buffer.from(payload));
    }
    this.chunks = all.length ? [all] : [];
  }

  private failAll(error: Error): void {
    const waiters = this.inflight.splice(0);
    for (const w of waiters) w.reject(error);
  }
}
