import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { Workspace } from "../api/workspace.js";
import { CoreError } from "../core/session.js";
import type { RelayOptions } from "../core/relay.js";
import { MCP_TOOLS, specText, TOKENIZER_ID } from "../spec/catalog.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export interface McpOptions {
  workDir?: string;
  projectPath?: string;
  allowOutside?: boolean;
  relay?: RelayOptions;
}

/**
 * Official Kreoda MCP server over stdio. Five progressive tools; every
 * mutation goes through the same authoritative headless workspace, typed
 * core commands and transactions used by the CLI and the autonomous agent.
 */
export class McpServer {
  private workspace: Workspace;
  private projectPath?: string;
  private readonly workDir: string;
  private readonly allowOutside: boolean;
  private requestQueue: Promise<void> = Promise.resolve();

  constructor(opts: McpOptions = {}) {
    this.workDir = resolve(opts.workDir ?? process.cwd());
    this.allowOutside = opts.allowOutside ?? false;
    if (opts.relay && opts.projectPath) throw new CoreError("BAD_PARAMS", "choose a live relay or a project path");
    this.projectPath = opts.relay ? undefined : resolve(opts.projectPath ?? process.env["KREODA_MCP_PROJECT"] ?? `${this.workDir}/model.icad`);
    this.workspace = new Workspace({ projectPath: this.projectPath, workDir: this.workDir, allowOutside: this.allowOutside, relay: opts.relay });
  }

  async run(input = process.stdin, output = process.stdout): Promise<void> {
    const rl = createInterface({ input, terminal: false });
    rl.on("line", (line) => {
      const request = this.requestQueue.then(() => this.handleLine(line, output));
      this.requestQueue = request.then(() => undefined, () => undefined);
    });
    await new Promise<void>((resolve) => rl.on("close", resolve));
    await this.requestQueue;
    await this.workspace.close();
  }

  private async handleLine(line: string, output: NodeJS.WritableStream): Promise<void> {
    if (!line.trim()) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(line) as JsonRpcRequest;
    } catch {
      this.write(output, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    if (req.id === undefined) return; // notification
    try {
      const result = await this.dispatch(req);
      this.write(output, { jsonrpc: "2.0", id: req.id, result });
    } catch (error) {
      const e = error as { code?: number; message?: string; data?: unknown };
      this.write(output, {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: typeof e.code === "number" ? e.code : -32603, message: e.message ?? String(error), data: e.data },
      });
    }
  }

  private async dispatch(req: JsonRpcRequest): Promise<unknown> {
    switch (req.method) {
      case "initialize": {
        if (!this.projectPath) await this.workspace.open();
        const requested = String(req.params?.["protocolVersion"] ?? PROTOCOL_VERSIONS[0]);
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false, subscribe: false },
          },
          serverInfo: { name: "kreoda", version: "0.2.0" },
          instructions: "Kreoda headless AI CAD. Use spec for progressive docs, model for KML, inspect for B-Rep queries, transaction for atomicity, export for verified files.",
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) };
      case "tools/call":
        return this.callTool(String(req.params?.["name"] ?? ""), (req.params?.["arguments"] as Record<string, unknown>) ?? {});
      case "resources/list":
        return {
          resources: [
            { uri: "kreoda://project/summary", name: "Project summary", mimeType: "application/json" },
            { uri: "kreoda://spec/kml", name: "KML specification", mimeType: "text/markdown" },
          ],
        };
      case "resources/read": {
        const uri = String(req.params?.["uri"] ?? "");
        if (uri === "kreoda://spec/kml") return { contents: [{ uri, mimeType: "text/markdown", text: specText("kml") }] };
        if (uri === "kreoda://project/summary") return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(await this.workspace.inspect("summary")) }] };
        throw Object.assign(new Error(`unknown resource ${uri}`), { code: -32602 });
      }
      case "prompts/list":
        return { prompts: [] };
      default:
        throw Object.assign(new Error(`method not found: ${req.method}`), { code: -32601 });
    }
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      let result: unknown;
      switch (name) {
        case "model":
          result = await this.toolModel(args);
          break;
        case "inspect":
          result = await this.toolInspect(args);
          break;
        case "transaction":
          result = await this.toolTransaction(args);
          break;
        case "export":
          result = await this.toolExport(args);
          break;
        case "spec":
          result = { text: specText(typeof args["topic"] === "string" ? args["topic"] : undefined), tokenizer: TOKENIZER_ID };
          break;
        default:
          throw Object.assign(new Error(`unknown tool ${name}`), { code: -32602 });
      }
      const text = JSON.stringify(result);
      const structuredContent = Array.isArray(result) ? { items: result }
        : result && typeof result === "object" ? result : { value: result };
      return {
        content: [{ type: "text", text: text.length > 400_000 ? `${text.slice(0, 400_000)}…TRUNCATED` : text }],
        structuredContent,
        isError: false,
      };
    } catch (error) {
      const e = error as { code?: string; message?: string; line?: number; column?: number; detail?: unknown };
      return {
        content: [{ type: "text", text: JSON.stringify({ error: { code: e.code ?? "TOOL_FAILED", message: e.message ?? String(error), line: e.line, column: e.column, detail: e.detail } }) }],
        isError: true,
      };
    }
  }

  private async switchProject(project: unknown): Promise<void> {
    if (typeof project !== "string" || !project) return;
    if (!this.projectPath) throw new CoreError("PERMISSION_DENIED", "open a different live project from Desktop");
    const target = this.workspace.safePath(project);
    if (target === this.projectPath) return;
    if (this.workspace.transactionId) throw new CoreError("TRANSACTION_OPEN", "project cannot change while a transaction is open");
    if (this.workspace.transactionState === "unknown") throw new CoreError("TRANSACTION_STATE_UNKNOWN", "project cannot change while transaction state is unknown");
    await this.workspace.close();
    this.projectPath = target;
    this.workspace = new Workspace({ projectPath: target, workDir: this.workDir, allowOutside: this.allowOutside });
    await this.workspace.open();
  }

  private async toolModel(args: Record<string, unknown>): Promise<unknown> {
    await this.switchProject(args["project"]);
    const script = String(args["script"] ?? "");
    if (!script.trim()) throw Object.assign(new Error("model needs a KML script"), { code: "BAD_PARAMS" });
    const report = await this.workspace.evaluate(script, {
      incremental: args["incremental"] === true,
      strict: args["strict"] !== false,
      save: args["save"] !== false,
      verifyExports: true,
    });
    let analysis: unknown = undefined;
    if (args["analyze"] === true && report.committed) {
      const v = await this.workspace.validate({ includeThickness: true });
      analysis = {
        ok: v.ok,
        findings: v.findings.slice(0, 20),
        bodies: v.bodies.map((b) => ({
          id: b.featureId,
          volume: b.volumeMm3,
          valid: b.brepValid,
          ...(b.bboxMm?.length === 6 ? {
            bboxMm: b.bboxMm,
            dimensionsMm: [b.bboxMm[3]! - b.bboxMm[0]!, b.bboxMm[4]! - b.bboxMm[1]!, b.bboxMm[5]! - b.bboxMm[2]!],
          } : {}),
          thickness: b.minimumThicknessMm,
        })),
      };
    }
    return compactModelReport(report, analysis);
  }

  private async toolInspect(args: Record<string, unknown>): Promise<unknown> {
    await this.switchProject(args["project"]);
    const method = String(args["method"] ?? "summary");
    const params = (args["params"] as Record<string, unknown>) ?? {};
    const result = await this.workspace.inspect(method, params);
    return compactInspect(method, result);
  }

  private async toolTransaction(args: Record<string, unknown>): Promise<unknown> {
    const action = String(args["action"] ?? "status");
    switch (action) {
      case "begin":
        return this.workspace.beginTransaction(typeof args["label"] === "string" ? args["label"] : undefined);
      case "commit":
        return this.workspace.commitTransaction();
      case "rollback":
        return this.workspace.rollbackTransaction();
      case "undo":
        return this.workspace.undo();
      case "redo":
        return this.workspace.redo();
      case "checkpoint":
        return this.workspace.checkpoint(typeof args["label"] === "string" ? args["label"] : "checkpoint");
      case "restore": {
        if (typeof args["path"] !== "string") throw Object.assign(new Error("restore needs path"), { code: "BAD_PARAMS" });
        const snap = await this.workspace.restoreCheckpoint(args["path"]);
        return { revision: snap.revision, featureCount: snap.features.length };
      }
      case "status": {
        await this.workspace.open();
        const snap = this.workspace.transactionState === "unknown" ? this.workspace.snapshot : await this.workspace.refresh();
        return {
          project: this.projectPath,
          revision: snap.revision,
          transactionId: this.workspace.transactionId,
          transactionState: this.workspace.transactionState,
          featureCount: snap.features.length,
          bodies: snap.features.filter((f) => f.bodyTip).map((f) => ({ id: f.bodyId, tip: f.featureId, type: f.type, volumeMm3: f.volumeMm3 })),
        };
      }
      default:
        throw Object.assign(new Error(`unknown transaction action ${action}`), { code: "BAD_PARAMS" });
    }
  }

  private async toolExport(args: Record<string, unknown>): Promise<unknown> {
    const result: Record<string, unknown> = {};
    if (typeof args["format"] === "string" && typeof args["path"] === "string") {
      result["export"] = await this.workspace.export(args["format"], args["path"], args["verify"] !== false);
    }
    if (typeof args["blueprint"] === "string") {
      result["blueprint"] = await this.workspace.render(args["blueprint"], { blueprint: true, width: numberOr(args["width"], 1400), height: numberOr(args["height"], 980) });
    }
    if (typeof args["render"] === "string") {
      const views = Array.isArray(args["views"]) ? args["views"].map(String) : ["iso"];
      result["render"] = await this.workspace.render(args["render"], {
        views: views as never,
        width: numberOr(args["width"], 1200),
        height: numberOr(args["height"], 900),
        mode: (args["mode"] as "shaded" | "wireframe" | "xray") ?? "shaded",
        ...(typeof args["explodeMm"] === "number" ? { explodeMm: args["explodeMm"] } : {}),
        ...(args["section"] && typeof args["section"] === "object" ? { section: args["section"] as never } : {}),
      });
    }
    if (Object.keys(result).length === 0) throw Object.assign(new Error("export needs format+path, render, or blueprint"), { code: "BAD_PARAMS" });
    return result;
  }

  private write(output: NodeJS.WritableStream, message: unknown): void {
    output.write(`${JSON.stringify(message)}\n`);
  }
}

function numberOr(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function compactModelReport(report: Awaited<ReturnType<Workspace["evaluate"]>>, analysis?: unknown): Record<string, unknown> {
  return {
    ok: report.ok,
    committed: report.committed,
    ...(report.staged ? { staged: true } : {}),
    revision: report.revision,
    symbols: report.symbols,
    asserts: report.asserts.map((a) => ({ ok: a.ok, check: a.text, ...(a.message ? { message: a.message } : {}), ...(a.value !== undefined ? { value: a.value } : {}), ...(a.comparison ? { comparison: a.comparison } : {}) })),
    warnings: report.warnings,
    exports: report.exports.map((e) => ({ path: e.path, format: e.format, ok: e.verification?.ok, checks: e.verification?.checks.filter((c) => !c.ok) })),
    renders: report.renders,
    ...(report.error ? { error: report.error } : {}),
    ...(analysis ? { analysis } : {}),
    diagnostics: report.compile.diagnostics.filter((d) => d.severity === "error"),
  };
}

function compactInspect(method: string, result: unknown): unknown {
  if ((method === "faces" || method === "edges") && result && typeof result === "object") {
    const r = result as Record<string, unknown[]>;
    const key = method;
    const list = (r[key] ?? []) as Record<string, unknown>[];
    return {
      count: list.length,
      truncated: list.length > 200,
      entities: list.slice(0, 200).map((e) => ({
        id: e["persistentId"],
        type: e["surfaceType"] ?? e["curveType"] ?? e["kind"],
        role: e["role"],
        ...(e["radiusMm"] !== undefined ? { radiusMm: e["radiusMm"] } : {}),
        ...(e["areaMm2"] !== undefined ? { areaMm2: round(e["areaMm2"] as number) } : {}),
        ...(e["lengthMm"] !== undefined ? { lengthMm: round(e["lengthMm"] as number) } : {}),
        ...(e["normal"] ? { normal: e["normal"] } : {}),
        ...(e["axis"] ? { axis: e["axis"] } : {}),
        ...(e["ambiguous"] ? { ambiguous: true } : {}),
      })),
      basis: "occt-persistent-topology",
    };
  }
  if (result && typeof result === "object") {
    const text = JSON.stringify(result);
    if (text.length > 200_000) return { truncated: true, text: text.slice(0, 200_000) };
  }
  return result;
}

function round(v: number): number {
  return Math.round(v * 1e3) / 1e3;
}
