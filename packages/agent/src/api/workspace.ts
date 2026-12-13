import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { CoreSession, CoreError, type Snapshot } from "../core/session.js";
import { RelayTransport, type RelayOptions } from "../core/relay.js";
import { findCoreBinary } from "../core/locate.js";
import { compileKml, type CompileResult } from "../kml/compile.js";
import { parseKml } from "../kml/syntax.js";
import { KmlRuntime, AssertFailure, type EvalResult, type KmlState } from "../kml/runtime.js";
import { renderToFiles, loadRenderBodies, type RenderRequestOptions } from "../render/service.js";
import { validateModel, type ValidationReport } from "../quality/validate.js";
import { checkMeshForPrint, meshStats, PRINT_PROFILES, suggestOrientations, type Finding, type PrintProfile } from "../quality/print.js";
import { verifyExport, type ExportVerification } from "../quality/export.js";
import { resolveWorkspacePath } from "./workspace-path.js";

export interface WorkspaceOptions {
  coreBinary?: string;
  projectPath?: string;
  documentId?: string;
  workDir?: string;
  allowOutside?: boolean;
  relay?: RelayOptions;
}

export interface EvaluationOptions {
  incremental?: boolean;
  strict?: boolean;
  save?: boolean;
  exportArtifacts?: boolean;
  render?: boolean;
  verifyExports?: boolean;
  outDir?: string;
  scriptPath?: string;
}

export interface EvaluationReport {
  compile: Pick<CompileResult, "diagnostics" | "plan" | "symbols">;
  ok: boolean;
  committed: boolean;
  staged?: boolean;
  revision?: number;
  asserts: EvalResult["asserts"];
  warnings: string[];
  symbols: Record<string, { featureId: string; type: string }>;
  exports: { path: string; format: string; verification?: ExportVerification }[];
  renders: { path: string; kind: string; bytes: number }[];
  error?: { code: string; message: string; detail?: unknown; transactionState?: "open" | "unknown" | null };
}

export class Workspace {
  readonly coreBinary: string;
  readonly projectPath?: string;
  readonly workDir: string;
  private readonly relay?: RelayOptions;
  private session: CoreSession | null = null;
  private opening: Promise<Snapshot> | null = null;
  private state: KmlState | null = null;
  private readonly undoStates: (KmlState | null)[] = [];
  private readonly redoStates: (KmlState | null)[] = [];
  private outerTx: string | null = null;
  private outerBefore: { snapshot: Snapshot; state: KmlState | null } | null = null;
  private snap: Snapshot | null = null;
  private transactionControl = false;

  constructor(opts: WorkspaceOptions = {}) {
    if (opts.relay && opts.projectPath) throw new CoreError("BAD_PARAMS", "choose a live relay or a project path");
    this.relay = opts.relay;
    this.coreBinary = opts.relay ? "" : opts.coreBinary ?? findCoreBinary(opts.workDir ?? process.cwd());
    const projectPath = opts.projectPath ? resolve(opts.projectPath) : undefined;
    this.projectPath = projectPath ? resolveWorkspacePath(dirname(projectPath), projectPath, opts.allowOutside) : undefined;
    this.workDir = resolve(opts.workDir ?? (this.projectPath ? dirname(this.projectPath) : process.cwd()));
    this.allowOutside = opts.allowOutside ?? false;
    this.documentId = opts.documentId ?? "headless";
  }

  private readonly documentId: string;
  private allowOutside: boolean;

  get current(): CoreSession {
    if (!this.session) throw new Error("workspace is not open");
    return this.session;
  }

  get snapshot(): Snapshot {
    if (!this.snap) throw new Error("workspace has no snapshot");
    return this.snap;
  }

  async open(fresh = false): Promise<Snapshot> {
    if (this.opening) return this.opening;
    if (this.session) return this.snapshot;
    const s = new CoreSession(this.coreBinary, this.documentId, this.relay ? new RelayTransport(this.relay) : undefined);
    this.session = s;
    const opening = (async (): Promise<Snapshot> => {
      const path = fresh ? undefined : this.projectPath;
      this.snap = await s.start(path);
      this.state = path ? await readProjectState(path, s.openedKmlStateJson, this.snap) : null;
      this.snap = await this.restoreVisibility(s, this.snap, this.state);
      return this.snapshot;
    })();
    this.opening = opening;
    try {
      return await opening;
    } catch (error) {
      if (this.session === s) {
        this.session = null;
        this.snap = null;
        this.state = null;
      }
      await s.close().catch(() => undefined);
      throw error;
    } finally {
      if (this.opening === opening) this.opening = null;
    }
  }

  async refresh(): Promise<Snapshot> {
    this.snap = await this.withTransactionOwner(() => this.current.snapshot());
    return this.snap;
  }

  async close(): Promise<void> {
    await this.opening?.catch(() => undefined);
    await this.session?.close();
    this.session = null;
    this.outerTx = null;
    this.outerBefore = null;
    this.undoStates.length = 0;
    this.redoStates.length = 0;
  }

  async evaluate(source: string, opts: EvaluationOptions = {}): Promise<EvaluationReport> {
    const compile = compileKml(source);
    if (!compile.ok || !compile.program) {
      return {
        compile: { diagnostics: compile.diagnostics, plan: compile.plan, symbols: compile.symbols },
        ok: false,
        committed: false,
        asserts: [],
        warnings: [],
        symbols: {},
        exports: [],
        renders: [],
        error: {
          code: compile.diagnostics.find((d) => d.severity === "error")?.code ?? "KML_COMPILE",
          message: "KML validation failed",
          detail: compile.diagnostics.filter((d) => d.severity === "error"),
          ...(this.transactionState ? { transactionState: this.transactionState } : {}),
        },
      };
    }
    if (!this.session) await this.open();
    const snap = await this.refresh();
    if (opts.incremental && !this.state && !this.relay) {
      return {
        compile: { diagnostics: compile.diagnostics, plan: compile.plan, symbols: compile.symbols },
        ok: false,
        committed: false,
        asserts: [],
        warnings: [],
        symbols: {},
        exports: [],
        renders: [],
        error: { code: "KML_STATE_MISSING", message: "incremental evaluation needs the state written by the first evaluation (same project path)" },
      };
    }
    const program = compile.program ?? parseKml(source);
    const runtime = new KmlRuntime({
      session: this.current,
      snapshot: snap,
      state: this.state,
      incremental: opts.incremental === true,
      live: Boolean(this.relay),
      strict: opts.strict !== false,
      scriptPath: opts.scriptPath,
      outDir: opts.outDir ?? this.workDir,
      allowOutside: this.allowOutside,
      transactionOwner: this.outerTx ?? undefined,
    }, program);
    let result: EvalResult;
    try {
      result = await runtime.run(program);
    } catch (error) {
      await this.restoreRolledBackTransaction();
      if (error instanceof AssertFailure) {
        return {
          compile: { diagnostics: compile.diagnostics, plan: compile.plan, symbols: compile.symbols },
          ok: false,
          committed: false,
          revision: this.snap?.revision,
          asserts: error.results,
          warnings: [this.transactionState === "unknown"
            ? "transaction state unknown after mandatory assertion failure"
            : this.transactionState === "open"
              ? "transaction remains open after mandatory assertion failure"
              : "transaction rolled back: mandatory assertion failed"],
          symbols: {},
          exports: [],
          renders: [],
          error: {
            code: "KML_ASSERT_FAILED",
            message: error.message,
            detail: error.results.filter((r) => !r.ok),
            ...(this.transactionState ? { transactionState: this.transactionState } : {}),
          },
        };
      }
      const e = error as { code?: string; message?: string; line?: number; column?: number; detail?: unknown };
      return {
        compile: { diagnostics: compile.diagnostics, plan: compile.plan, symbols: compile.symbols },
        ok: false,
        committed: false,
        asserts: runtime.getAssertions(),
        warnings: [],
        symbols: {},
        exports: [],
        renders: [],
        error: {
          code: e.code ?? "KML_RUNTIME",
          message: error instanceof CoreError ? error.response?.errorMessage ?? error.message : e.message ?? String(error),
          detail: error instanceof CoreError ? error.response : { line: e.line, column: e.column, detail: e.detail },
          ...(this.transactionState ? { transactionState: this.transactionState } : {}),
        },
      };
    }
    this.snap = await this.refresh();
    if (result.committed && this.snap.revision !== snap.revision) this.rememberCommit(this.state);
    this.state = result.state;
    if (!result.staged && opts.save !== false && this.projectPath) {
      try {
        await this.saveProject();
      } catch (error) {
        return {
          compile: { diagnostics: compile.diagnostics, plan: compile.plan, symbols: compile.symbols },
          ok: false, committed: result.committed, revision: this.snap.revision,
          asserts: result.asserts, warnings: result.warnings, symbols: result.symbols, exports: [], renders: [],
          error: { code: "SAVE_FAILED", message: `Model committed in memory. Project save failed: ${(error as Error).message}` },
        };
      }
    }
    const exports: EvaluationReport["exports"] = [];
    for (const request of result.exports) {
      try {
        const path = this.safePath(request.path);
        await mkdir(dirname(path), { recursive: true });
        await this.saveTo(path);
        const verification = request.verify && opts.verifyExports !== false
          ? await verifyExport(this.current, path, this.coreBinary, request.format)
          : undefined;
        exports.push({ path, format: request.format, ...(verification ? { verification } : {}) });
      } catch (error) {
        exports.push({
          path: request.path,
          format: request.format,
          verification: { ok: false, path: request.path, format: request.format, bytes: 0, checks: [{ code: "EXPORT_FAILED", ok: false, detail: (error as Error).message }] },
        });
      }
    }
    const renders: EvaluationReport["renders"] = [];
    for (const request of result.renders) {
      const artifacts = await renderToFiles(this.current, this.safePath(request.path), request.options as RenderRequestOptions, undefined, (path) => this.safePath(path));
      renders.push(...artifacts.files.map((f) => ({ path: f.path, kind: f.kind, bytes: f.bytes })));
    }
    const failedAssert = result.asserts.filter((a) => !a.ok);
    return {
      compile: { diagnostics: compile.diagnostics, plan: compile.plan, symbols: compile.symbols },
      ok: failedAssert.length === 0 && exports.every((e) => !e.verification || e.verification.ok),
      committed: result.committed,
      ...(result.staged ? { staged: true } : {}),
      revision: result.revision,
      asserts: result.asserts,
      warnings: result.warnings,
      symbols: result.symbols,
      exports,
      renders,
      ...(failedAssert.length > 0
        ? { error: { code: "KML_ASSERT_FAILED", message: `${failedAssert.length} assertion(s) failed`, detail: failedAssert } }
        : {}),
    };
  }

  async beginTransaction(id = `tx${Date.now()}`): Promise<{ transactionId: string; revision: number }> {
    return this.withTransactionControl(async () => {
      if (!this.session) await this.open();
      if (this.outerTx) throw new CoreError("TRANSACTION_BUSY", `transaction ${this.outerTx} is already open`);
      try {
        const r = await this.current.beginTransaction(id, (snapshot) => {
          this.snap = snapshot;
          this.outerBefore = { snapshot, state: this.state ? structuredClone(this.state) : null };
        });
        this.outerTx = id;
        return { transactionId: id, revision: Number(r["revision"] ?? this.snapshot.revision) };
      } catch (error) {
        if (this.current.hasTransaction(id)) this.outerTx = id;
        else this.outerBefore = null;
        throw error;
      }
    });
  }

  async commitTransaction(): Promise<{ transactionId: string; revision: number; saveError?: string }> {
    return this.withTransactionControl(async () => {
      if (!this.outerTx) throw new CoreError("NO_TRANSACTION", "no workspace transaction is open");
      const id = this.outerTx;
      try {
        await this.current.commitTransaction(id);
      } catch (error) {
        if (this.current.hasTransaction(id) && this.current.transactionState === "unknown") {
          try {
            await this.current.rollbackTransaction(id);
          } catch {
            // Keep the transaction marked unknown when the core cannot confirm rollback.
          }
        }
        if (!this.current.hasTransaction(id) && this.current.hasConfirmedRollback(id)) await this.restoreTransactionBackup();
        throw error;
      }
      const before = this.outerBefore;
      this.outerTx = null;
      this.outerBefore = null;
      this.snap = await this.current.snapshot();
      if (before && this.snap.revision !== before.snapshot.revision) this.rememberCommit(before.state);
      if (this.state) this.state.revision = this.snap.revision;
      if (this.projectPath) {
        try {
          await this.saveProject();
        } catch (error) {
          return { transactionId: id, revision: this.snap.revision, saveError: (error as Error).message };
        }
      }
      return { transactionId: id, revision: this.snap.revision };
    });
  }

  async rollbackTransaction(): Promise<{ transactionId: string; revision: number }> {
    return this.withTransactionControl(async () => {
      if (!this.outerTx) throw new CoreError("NO_TRANSACTION", "no workspace transaction is open");
      const id = this.outerTx;
      await this.current.rollbackTransaction(id);
      await this.restoreTransactionBackup();
      this.snap = await this.current.snapshot();
      return { transactionId: id, revision: this.snap.revision };
    });
  }

  get transactionId(): string | null {
    return this.outerTx;
  }

  get transactionState(): "open" | "unknown" | null {
    return this.session?.transactionState ?? null;
  }

  private withTransactionOwner<T>(fn: () => Promise<T>): Promise<T> {
    return this.outerTx ? this.current.withTransactionOwner(this.outerTx, fn) : fn();
  }

  private withTransactionControl<T>(fn: () => Promise<T>): Promise<T> {
    if (this.transactionControl) return Promise.reject(new CoreError("TRANSACTION_BUSY", "a workspace transaction operation is already in progress"));
    this.transactionControl = true;
    return fn().finally(() => { this.transactionControl = false; });
  }

  private async restoreRolledBackTransaction(): Promise<void> {
    const id = this.outerTx;
    if (!id || this.current.hasTransaction(id) || !this.current.hasConfirmedRollback(id)) return;
    await this.restoreTransactionBackup();
    try {
      this.snap = await this.current.snapshot();
    } catch {
      // The core may have closed after confirming rollback; retain last confirmed snapshot.
    }
  }

  private async restoreTransactionBackup(): Promise<void> {
    this.outerTx = null;
    const before = this.outerBefore;
    this.outerBefore = null;
    if (before) {
      this.snap = before.snapshot;
      this.state = before.state ? structuredClone(before.state) : null;
    }
  }

  private rejectTransactionOutput(action: string): void {
    if (this.outerTx || this.transactionState === "open") throw new CoreError("ARTIFACT_IN_TRANSACTION", `${action} is unavailable inside an open transaction`);
    if (this.transactionState === "unknown") throw new CoreError("TRANSACTION_STATE_UNKNOWN", `${action} is unavailable while transaction state is unknown`);
  }

  async undo(): Promise<{ revision: number; saveError?: string }> {
    return this.applyHistory(8, this.undoStates, this.redoStates);
  }

  async redo(): Promise<{ revision: number; saveError?: string }> {
    return this.applyHistory(9, this.redoStates, this.undoStates);
  }

  private rememberCommit(previous: KmlState | null): void {
    this.undoStates.push(previous);
    this.redoStates.length = 0;
  }

  private async applyHistory(command: 8 | 9, from: (KmlState | null)[], to: (KmlState | null)[]): Promise<{ revision: number; saveError?: string }> {
    if (this.outerTx) throw new CoreError("TRANSACTION_OPEN", "commit or rollback the open transaction first");
    await this.open();
    const before = await this.refresh();
    await this.current.command(command, {});
    this.snap = await this.current.snapshot();
    if (before.revision !== this.snap.revision) {
      to.push(this.state);
      const previous = from.pop();
      this.state = restrictState(previous === undefined ? this.state : previous, this.snap);
      if (this.projectPath) {
        try {
          await this.saveProject();
        } catch (error) {
          return { revision: this.snap.revision, saveError: (error as Error).message };
        }
      }
    }
    return { revision: this.snap.revision };
  }

  async checkpoint(label = "checkpoint"): Promise<{ path: string; revision: number }> {
    this.rejectTransactionOutput("checkpoint");
    if (!this.projectPath) throw new Error("checkpoint requires a project path");
    await this.open();
    const root = dirname(this.projectPath);
    const dir = resolveWorkspacePath(root, ".kreoda-checkpoints", this.allowOutside);
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const base = this.projectPath.split(/[\\/]/).pop() ?? "model.icad";
    const path = resolveWorkspacePath(root, join(dir, `${stamp}-${label.replace(/[^A-Za-z0-9_-]/g, "_")}-${randomUUID()}-${base}`), this.allowOutside);
    await this.saveTo(path);
    return { path, revision: this.snapshot.revision };
  }

  async restoreCheckpoint(path: string): Promise<Snapshot> {
    this.rejectTransactionOutput("restore");
    if (this.relay) throw new CoreError("PERMISSION_DENIED", "restore the live project from Desktop");
    const p = this.safePath(path);
    if (!(await stat(p)).isFile()) throw new CoreError("BAD_PATH", "checkpoint must be a file");
    const s = new CoreSession(this.coreBinary, this.documentId);
    let restored: Snapshot;
    let state: KmlState | null;
    try {
      restored = await s.start(p);
      state = await readProjectState(p, s.openedKmlStateJson, restored);
      restored = await this.restoreVisibility(s, restored, state);
      if (this.projectPath && p !== this.projectPath) {
        const target = resolveWorkspacePath(dirname(this.projectPath), this.projectPath, this.allowOutside);
        await s.save(target, state ? JSON.stringify(restrictState(state, restored)) : "");
      }
    } catch (error) {
      await s.close().catch(() => undefined);
      throw error;
    }
    await this.session?.close();
    this.session = s;
    this.snap = restored;
    this.state = state;
    this.undoStates.length = 0;
    this.redoStates.length = 0;
    return this.snap;
  }

  async saveProject(path = this.projectPath): Promise<string> {
    this.rejectTransactionOutput("save");
    if (!path) throw new Error("no project path configured");
    if (!this.session) await this.open();
    const target = path === this.projectPath
      ? resolveWorkspacePath(dirname(path), path, this.allowOutside)
      : this.safePath(path);
    await mkdir(dirname(target), { recursive: true });
    await this.saveTo(target);
    return target;
  }

  async validate(opts: { minWallMm?: number; includeThickness?: boolean; featureId?: string } = {}): Promise<ValidationReport> {
    if (!this.session) await this.open();
    return this.withTransactionOwner(() => validateModel(this.current, opts));
  }

  async export(format: string, path: string, verify = true): Promise<ExportVerification> {
    this.rejectTransactionOutput("export");
    if (this.relay) throw new CoreError("PERMISSION_DENIED", "export the live project from Desktop");
    if (!this.session) await this.open();
    const target = this.safePath(path);
    await mkdir(dirname(target), { recursive: true });
    const ext = format.toLowerCase();
    if (!["icad", "step", "stp", "stl", "3mf", "obj", "gltf", "glb"].includes(ext)) throw new Error(`unsupported export format ${format}`);
    await this.saveTo(target);
    return verify
      ? verifyExport(this.current, target, this.coreBinary, ext === "stp" ? "step" : ext)
      : { ok: true, path: target, format: ext, bytes: (await stat(target)).size, checks: [] };
  }

  async render(path: string, opts: RenderRequestOptions = {}): Promise<{ files: { path: string; kind: string; bytes: number }[]; warnings: string[] }> {
    this.rejectTransactionOutput("render");
    if (!this.session) await this.open();
    return renderToFiles(this.current, this.safePath(path), opts, undefined, (target) => this.safePath(target));
  }

  async printCheck(opts: {
    profile?: string;
    material?: string;
    minWallMm?: number;
    overhangDeg?: number;
    visualPath?: string;
  } = {}): Promise<{
    profile: PrintProfile;
    material: string;
    findings: Finding[];
    summary: { errors: number; warnings: number; info: number };
    orientations: ReturnType<typeof suggestOrientations>;
    massEstimateG: number | null;
    visualMap?: string;
  }> {
    if (!this.session) await this.open();
    if (opts.visualPath) this.rejectTransactionOutput("print render");
    return this.withTransactionOwner(async () => {
    const profile = PRINT_PROFILES[opts.profile ?? "bambu-x1c"] ?? PRINT_PROFILES["generic-fdm"]!;
    const material = opts.material ?? "pla";
    const bodies = await loadRenderBodies(this.current);
    const findings: Finding[] = [];
    let mass = 0;
    const triangleColors = new Map<string, Uint8Array>();
    for (const body of bodies) {
      let thickness: number | null = null;
      let com: [number, number, number] | null = null;
      try {
        const t = await this.current.query<{ minimumThicknessMm: number | null }>("measureMinimumThickness", { featureId: body.name, maxSamples: 512 });
        thickness = t.minimumThicknessMm;
      } catch {
        thickness = null;
      }
      try {
        const m = await this.current.query<{ centroidMm: [number, number, number]; massKg: number }>("measureMassProperties", {
          featureId: body.name,
          densityKgPerM3: profile.materials[material]?.densityKgPerM3 ?? 0,
        });
        com = m.centroidMm;
        mass += m.massKg * 1000;
      } catch {
        com = null;
      }
      const bodyFindings = checkMeshForPrint(body, {
        profile,
        material,
        exactMinimumThicknessMm: thickness,
        centerOfMassMm: com,
        ...(opts.minWallMm !== undefined ? { minWallMm: opts.minWallMm } : {}),
        ...(opts.overhangDeg !== undefined ? { overhangDeg: opts.overhangDeg } : {}),
      });
      findings.push(...bodyFindings);
      const mask = bodyFindings.find((f) => f.triangleMask)?.triangleMask;
      if (mask) triangleColors.set(body.name, mask);
    }
    const summary = {
      errors: findings.filter((f) => f.severity === "error").length,
      warnings: findings.filter((f) => f.severity === "warning").length,
      info: findings.filter((f) => f.severity === "info").length,
    };
    const first = bodies[0];
    const orientations = first ? suggestOrientations(first, profile) : [];
    let visualMap: string | undefined;
    if (opts.visualPath && bodies.length > 0) {
      const artifacts = await renderToFiles(this.current, this.safePath(opts.visualPath), { views: ["iso", "front"], width: 900, height: 700 }, triangleColors, (target) => this.safePath(target));
      visualMap = artifacts.files[0]?.path;
    }
    return { profile, material, findings, summary, orientations, massEstimateG: mass || null, ...(visualMap ? { visualMap } : {}) };
    });
  }

  async inspect(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.session) await this.open();
    return this.withTransactionOwner(() => this.inspectCurrent(method, params));
  }

  private async inspectCurrent(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "summary":
      case "model": {
        const snap = await this.refresh();
        const tips = snap.features.filter((f) => f.bodyTip);
        return {
          documentId: snap.documentId,
          revision: snap.revision,
          units: "mm",
          featureCount: snap.features.length,
          bodies: tips.map((f) => ({
            id: f.bodyId ?? f.featureId,
            tip: f.featureId,
            type: f.type,
            volumeMm3: f.volumeMm3,
            visible: f.bodyVisible,
            status: f.status,
          })),
          sketches: snap.sketches.map((s) => ({ id: s.featureId, plane: s.planeKind, points: s.points, constraints: s.constraints })),
        };
      }
      case "features": {
        const snapshot = await this.refresh();
        const featureIds = new Set(snapshot.features.map((feature) => feature.featureId));
        const labelsByFeature = new Map<string, string[]>();
        for (const [label, ref] of Object.entries(this.state?.labels ?? {})) {
          if (ref.kind !== "feature" || !featureIds.has(ref.featureId)) continue;
          const labels = labelsByFeature.get(ref.featureId) ?? [];
          labels.push(label);
          labelsByFeature.set(ref.featureId, labels);
        }
        return snapshot.features.map((feature) => ({
          ...compactFeature(feature),
          ...(labelsByFeature.has(feature.featureId) ? { kmlLabels: labelsByFeature.get(feature.featureId)! } : {}),
        }));
      }
      case "body": {
        const id = String(params["id"] ?? params["featureId"] ?? "");
        if (!id) throw new CoreError("BAD_PARAMS", "body inspect needs id");
        const snap = await this.refresh();
        const f = snap.features.find((x) => x.featureId === id || x.bodyId === id || x.bodyTip);
        if (!f) throw new CoreError("NOT_FOUND", `no body ${id}`);
        return { ...compactFeature(f), history: snap.features.filter((x) => x.bodyId === f.bodyId).map(compactFeature) };
      }
      case "faces":
      case "edges": {
        const featureId = String(params["featureId"] ?? params["id"] ?? "");
        const mapped: Record<string, unknown> = { ...params };
        delete mapped["method"];
        if (featureId && !mapped["featureId"]) mapped["featureId"] = featureId;
        if (!mapped["featureId"]) {
          const snap = await this.refresh();
          const tip = snap.features.find((f) => f.bodyTip);
          if (tip) mapped["featureId"] = tip.featureId;
        }
        const r = await this.current.query<Record<string, unknown[]>>(method === "faces" ? "findFaces" : "findEdges", mapped);
        return { ...r, basis: "occt-persistent-topology" };
      }
      case "volume":
      case "area":
      case "bbox":
      case "mass": {
        const featureId = params["featureId"] ?? params["id"];
        if (!featureId) {
          const { modelMetrics } = await import("../geometry/model.js");
          const m = await modelMetrics(this.current, await this.refresh(), typeof params["densityKgPerM3"] === "number" ? params["densityKgPerM3"] : 0);
          if (method === "bbox") return { bboxMm: m.bboxMm, solidCount: m.solids, bodyCount: m.bodies, basis: "brep-displayed-solids" };
          if (method === "volume") return { volumeMm3: m.volumeMm3, bodies: m.bodies, solids: m.solids, basis: "brep-displayed-solids" };
          if (method === "mass") return { massKg: m.massKg, volumeMm3: m.volumeMm3, basis: "brep-displayed-solids" };
          return this.current.query("measureArea", { ...params });
        }
        const q = method === "bbox" ? "getBoundingBox" : method === "mass" ? "measureMassProperties" : method === "area" ? "measureArea" : "measureVolume";
        return this.current.query(q, { ...params, featureId });
      }
      case "distance":
      case "angle":
        return this.current.query(method === "distance" ? "measureDistance" : "measureAngle", params);
      case "thickness":
        return this.current.query("measureMinimumThickness", params);
      case "interference":
        return this.current.query("measureInterferences", params);
      case "validate":
        return this.current.query("validateDocument", params);
      case "radius":
      case "diameter":
        return this.current.query(method === "radius" ? "measureRadius" : "measureDiameter", params);
      case "manipulators":
        return this.current.query("getManipulators", params);
      case "select": {
        // Semantic selector evaluation against a feature tip.
        const { resolveSelector } = await import("../geometry/selectors.js");
        const selector = params["selector"] as never;
        if (!selector) throw new CoreError("BAD_PARAMS", "select needs selector");
        const featureId = String(params["featureId"] ?? (await this.refresh()).features.find((f) => f.bodyTip)?.featureId ?? "");
        const items = await resolveSelector({ session: this.current, featureId, snapshot: () => this.current.snapshot() }, selector);
        return { entities: items, count: items.length, basis: "persistent-topology" };
      }
      case "topology": {
        const snap = await this.refresh();
        const tip = snap.features.find((f) => f.bodyTip);
        if (!tip) return { bodies: [], revision: snap.revision };
        const faces = await this.current.query<{ faces: { surfaceType?: string; radiusMm?: number }[] }>("findFaces", { featureId: tip.featureId });
        const edges = await this.current.query<{ edges: { curveType?: string }[] }>("findEdges", { featureId: tip.featureId });
        const counts: Record<string, number> = {};
        for (const f of faces.faces) counts[f.surfaceType ?? "other"] = (counts[f.surfaceType ?? "other"] ?? 0) + 1;
        const edgeCounts: Record<string, number> = {};
        for (const e of edges.edges) edgeCounts[e.curveType ?? "other"] = (edgeCounts[e.curveType ?? "other"] ?? 0) + 1;
        return { featureId: tip.featureId, faceCount: faces.faces.length, edgeCount: edges.edges.length, surfaces: counts, curves: edgeCounts };
      }
      default:
        throw new CoreError("BAD_PARAMS", `unknown inspect method ${method}`);
    }
  }

  private async restoreVisibility(session: CoreSession, snapshot: Snapshot, state: KmlState | null): Promise<Snapshot> {
    const missing = snapshot.features.filter((feature) => !feature.hidden && state?.hidden?.includes(feature.featureId));
    for (const feature of missing) {
      await session.command(65, { featureId: feature.featureId, visible: false });
    }
    return missing.length ? session.snapshot() : snapshot;
  }

  private async saveTo(path: string): Promise<void> {
    const extension = extname(path).toLowerCase();
    const state = extension === ".icad" || !extension ? restrictState(this.state, this.snapshot) : null;
    await this.current.save(path, state ? JSON.stringify(state) : "");
  }

  get kmlState(): KmlState | null {
    return this.state;
  }

  safePath(raw: string): string {
    return resolveWorkspacePath(this.workDir, raw, this.allowOutside);
  }
}

async function readProjectState(path: string, embedded: string | undefined, snapshot: Snapshot): Promise<KmlState | null> {
  try {
    const text = embedded ?? await readFile(resolveWorkspacePath(dirname(path), `${path}.kmlstate.json`), "utf8");
    const state = JSON.parse(text) as KmlState | null;
    if (state?.version !== 1 || typeof state.scriptHash !== "string" ||
        !isStateMap(state.symbols) || !isStateMap(state.ops) ||
        (state.labels !== undefined && !isStateMap(state.labels)) ||
        (state.hidden !== undefined && !Array.isArray(state.hidden))) return null;
    return restrictState(state, snapshot);
  } catch {
    return null;
  }
}

function isStateMap(value: unknown): value is Record<string, { featureId: string }> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every((entry) => entry && typeof entry.featureId === "string");
}

function restrictState(state: KmlState | null, snapshot: Snapshot): KmlState | null {
  if (!state) return null;
  const surviving = new Set(snapshot.features.map((feature) => feature.featureId));
  const keep = <T extends { featureId: string }>(entries: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(entries).filter(([, entry]) => surviving.has(entry.featureId)));
  return {
    ...state,
    symbols: keep(state.symbols),
    ops: keep(state.ops),
    ...(state.labels ? { labels: keep(state.labels) } : {}),
    ...(state.hidden ? { hidden: state.hidden.filter((id) => surviving.has(id)) } : {}),
    revision: snapshot.revision,
  };
}

function compactFeature(f: Snapshot["features"][number]): Record<string, unknown> {
  return {
    id: f.featureId,
    type: f.type,
    ...(f.bodyId ? { body: f.bodyId } : {}),
    ...(f.bodyTip ? { tip: true } : {}),
    params: f.paramsMm,
    deps: f.dependsOn,
    ...(f.volumeMm3 !== undefined ? { volumeMm3: Math.round(f.volumeMm3 * 1e3) / 1e3 } : {}),
    ...(f.geometryCurrent === false ? { status: f.status, error: f.error } : {}),
  };
}
