import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { decodeMeshUpdate, type MeshData } from "./flatbuffers.js";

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
  private activeTx: string | null = null;
  private closed = false;
  private stderrTail: string[] = [];
  documentId: string;

  constructor(
    readonly binary: string,
    documentId = "headless",
  ) {
    this.documentId = documentId;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  async start(path?: string): Promise<Snapshot> {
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
    } else {
      const created = await this.rawRequest(COMMAND.CreateDocument, {});
      if (created.status !== "ok") throw new CoreError("CREATE_DOCUMENT_FAILED", String(created.errorMessage ?? "create failed"), created);
    }
    return this.snapshot();
  }

  async snapshot(): Promise<Snapshot> {
    const r = await this.rawRequest(COMMAND.RequestSnapshot, {});
    return { ...(r as unknown as Snapshot), documentId: (r["documentId"] as string) ?? this.documentId };
  }

  transaction<T>(name: string, fn: () => Promise<T>): Promise<T> {
    // Joining a caller-owned transaction: the caller decides commit/rollback.
    if (this.activeTx) return fn();
    return this.serial(async () => {
      const tid = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128) || "tx";
      const started = await this.rawRequest(COMMAND.BeginTransaction, { transactionId: tid });
      if (started.status !== "ok") throw new CoreError(String(started.errorCode), String(started.errorMessage), started);
      this.activeTx = tid;
      try {
        const value = await fn();
        const committed = await this.rawRequest(COMMAND.CommitTransaction, { transactionId: tid });
        if (committed.status !== "ok") {
          throw new CoreError(String(committed.errorCode ?? "COMMIT_FAILED"), String(committed.errorMessage ?? "commit failed"), committed);
        }
        return value;
      } catch (error) {
        if (this.child && !this.closed) {
          await this.rawRequest(COMMAND.RollbackTransaction, { transactionId: tid }).catch(() => undefined);
        }
        throw error;
      } finally {
        this.activeTx = null;
      }
    });
  }

  /** Raw typed command. Inside an open transaction, joins it automatically. */
  command(type: number, body: Record<string, unknown> = {}, opts: { transactionId?: string } = {}): Promise<CoreResponse> {
    const exec = async (): Promise<CoreResponse> => {
      const payload = await this.rawRequest(type, body, opts);
      if (payload.status === "error") {
        throw new CoreError(String(payload.errorCode ?? "CORE_ERROR"), String(payload.errorMessage ?? "core command failed"), payload);
      }
      return payload;
    };
    // The transaction owner is already serialized; re-entering the queue
    // would deadlock until the transaction closed.
    return this.activeTx ? exec() : this.serial(exec);
  }

  /** Mesh request returns the decoded derived tessellation. */
  async mesh(featureId: string, lod = 2): Promise<MeshData> {
    const exec = () => this.rawBytes(COMMAND.RequestMesh, { featureId, lod });
    const payload = await (this.activeTx ? exec() : this.serial(exec));
    try {
      return decodeMeshUpdate(payload);
    } catch (error) {
      // Errors are JSON envelopes even on the mesh channel.
      let detail = "";
      try {
        detail = payload.toString("utf8");
      } catch {
        /* ignore */
      }
      throw new CoreError("MESH_DECODE_FAILED", `${(error as Error).message} ${detail}`.trim());
    }
  }

  async query<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const r = await this.command(COMMAND.RequestSessionQuery, { method, params });
    return r["result"] as T;
  }

  async save(path: string): Promise<void> {
    const r = await this.command(COMMAND.SaveDocument, { path });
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
    if (!this.child) return;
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
      ...(transactionId || this.activeTx ? { transactionId: transactionId ?? this.activeTx } : {}),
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
    const payload = await this.send(type, body, opts.transactionId);
    try {
      return JSON.parse(payload.toString("utf8")) as CoreResponse;
    } catch {
      throw new CoreError("BAD_CORE_RESPONSE", payload.toString("utf8").slice(0, 400));
    }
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
