import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Workspace } from "../api/workspace.js";
import { specText } from "../spec/catalog.js";
import { proxyTokens, toolSchemaProxyTokens } from "../spec/catalog.js";
import { OpenAIConfigFromEnv, type ChatMessage, type ChatProvider } from "./provider.js";
import type { ValidationReport } from "../quality/validate.js";

export interface Requirement {
  id: string;
  text: string;
  kind: "dimensions" | "diameter" | "wall" | "height" | "printable" | "valid" | "no_interference" | "unknown";
  values?: number[];
  toleranceMm: number;
}

export interface ComplianceRow {
  id: string;
  requirement: string;
  status: "pass" | "fail" | "unverified";
  measured?: unknown;
  required?: unknown;
  note?: string;
}

export interface AgentOptions {
  task: string;
  workspace: Workspace;
  provider: ChatProvider;
  maxIterations?: number;
  maxTokens?: number;
  timeBudgetMs?: number;
  printProfile?: string;
  material?: string;
  onEvent?: (event: { iteration: number; type: string; detail: unknown }) => void;
}

export interface AgentResult {
  ok: boolean;
  status: "completed" | "budget_exhausted" | "provider_error" | "not_converged";
  iterations: number;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number; proxyMessages: number };
  requirements: Requirement[];
  compliance: ComplianceRow[];
  asserts: { ok: boolean; text: string; value?: unknown }[];
  validation?: { ok: boolean; errors: number; warnings: number; findings: unknown[] };
  artifacts: { exports: unknown[]; renders: unknown[]; checkpoint?: string };
  transcript: { role: string; content: string; toolCalls?: { name: string; args: string }[] }[];
  error?: { code: string; message: string };
}

export function extractRequirements(task: string): Requirement[] {
  const out: Requirement[] = [];
  let n = 0;
  const add = (kind: Requirement["kind"], text: string, values?: number[], toleranceMm = 0.5): void => {
    if (out.some((r) => r.kind === kind && JSON.stringify(r.values) === JSON.stringify(values))) return;
    out.push({ id: `req-${++n}`, text, kind, ...(values ? { values } : {}), toleranceMm });
  };
  add("valid", "valid closed B-Rep solid");
  for (const m of task.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:mm)?\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*(?:mm)?\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*(?:mm)?/gi)) {
    add("dimensions", m[0], [Number(m[1]!.replace(",", ".")), Number(m[2]!.replace(",", ".")), Number(m[3]!.replace(",", "."))]);
  }
  for (const m of task.matchAll(/(?:diametro|diameter|foro|hole|bore|alesaggio)\D{0,24}?(\d+(?:[.,]\d+)?)\s*(?:mm)?/gi)) {
    add("diameter", m[0], [Number(m[1]!.replace(",", "."))]);
  }
  for (const m of task.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:mm|millimetri)?\s*(?:di\s+)?(?:diametro|diameter|foro|hole|bore)/gi)) {
    add("diameter", m[0], [Number(m[1]!.replace(",", "."))]);
  }
  for (const m of task.matchAll(/(?:diametro|diameter)\s*(?:da|di|of)?\s*(\d+(?:[.,]\d+)?)\s*(?:mm|millimetri)/gi)) {
    add("diameter", m[0], [Number(m[1]!.replace(",", "."))]);
  }
  for (const m of task.matchAll(/(?:spessore|thickness|parete|wall)\D{0,24}?(\d+(?:[.,]\d+)?)\s*(?:mm|millimetri)?/gi)) {
    const v = Number(m[1]!.replace(",", "."));
    if (Number.isFinite(v) && v > 0 && v < 100) add("wall", m[0], [v]);
  }
  for (const m of task.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:mm|millimetri)?\s*(?:di\s+)?(?:spessore|thickness|parete|wall)/gi)) {
    const v = Number(m[1]!.replace(",", "."));
    if (Number.isFinite(v) && v > 0 && v < 100) add("wall", m[0], [v]);
  }
  for (const m of task.matchAll(/(?:altezza|height)\D{0,24}?(\d+(?:[.,]\d+)?)\s*(?:mm|millimetri)/gi)) {
    add("height", m[0], [Number(m[1]!.replace(",", "."))]);
  }
  if (/(stampa|stampabile|print|3d print|fdm)/i.test(task)) add("printable", "FDM printable within the selected profile");
  if (/(interfer|incastr|assemblag|assembly|fit|accoppi)/i.test(task)) add("no_interference", "no unintended interference between components");
  if (/[A-Za-z]/.test(task)) add("unknown", task.trim().slice(0, 400));
  return out;
}

export async function evaluateRequirements(
  requirements: Requirement[],
  workspace: Workspace,
  validation: ValidationReport,
  opts: { printProfile?: string; material?: string } = {},
): Promise<ComplianceRow[]> {
  const snap = await workspace.refresh();
  const tips = snap.features.filter((f) => f.bodyTip);
  let bbox: number[] | undefined;
  try {
    const r = (await workspace.inspect("bbox")) as { bboxMm?: number[] };
    bbox = r.bboxMm;
  } catch {
    bbox = undefined;
  }
  const size = bbox ? [bbox[3]! - bbox[0]!, bbox[4]! - bbox[1]!, bbox[5]! - bbox[2]!] : undefined;
  let thickness: number | null = null;
  if (tips[0]) {
    try {
      const t = await workspace.inspect("thickness", { featureId: tips[0].featureId, maxSamples: 512 });
      thickness = (t as { minimumThicknessMm: number | null }).minimumThicknessMm;
    } catch {
      thickness = null;
    }
  }
  const holeDiameters = snap.features.filter((f) => f.type === "Hole" || f.type === "HolePattern").map((f) => f.paramsMm[0] ?? 0);
  const rows: ComplianceRow[] = [];
  for (const r of requirements) {
    if (r.kind === "valid") {
      rows.push({ id: r.id, requirement: r.text, status: validation.geometryValid ? "pass" : "fail", measured: validation.geometryValid, required: true });
    } else if (r.kind === "dimensions") {
      const want = r.values!;
      const ok = Boolean(size && want.every((v, i) => Math.abs(size[i]! - v) <= r.toleranceMm));
      rows.push({ id: r.id, requirement: r.text, status: ok ? "pass" : "fail", measured: size, required: want });
    } else if (r.kind === "diameter") {
      const want = r.values![0]!;
      const match = holeDiameters.find((d) => Math.abs(d - want) <= r.toleranceMm);
      rows.push({
        id: r.id, requirement: r.text, status: match !== undefined ? "pass" : holeDiameters.length === 0 ? "fail" : "unverified",
        measured: holeDiameters, required: want,
        ...(match === undefined && holeDiameters.length > 0 ? { note: "no hole matches; the requirement may refer to a non-hole cylindrical feature" } : {}),
      });
    } else if (r.kind === "wall") {
      const want = r.values![0]!;
      const ok = thickness !== null && thickness >= want - r.toleranceMm;
      rows.push({ id: r.id, requirement: r.text, status: ok ? "pass" : thickness === null ? "unverified" : "fail", measured: thickness, required: `>= ${want} mm` });
    } else if (r.kind === "height") {
      const want = r.values![0]!;
      const ok = Boolean(size && size[2]! <= want + r.toleranceMm && size[2]! >= want - Math.max(r.toleranceMm, want * 0.02));
      rows.push({ id: r.id, requirement: r.text, status: ok ? "pass" : "fail", measured: size?.[2], required: want });
    } else if (r.kind === "no_interference") {
      const count = validation.interference?.pairs.length ?? 0;
      rows.push({ id: r.id, requirement: r.text, status: count === 0 ? "pass" : "fail", measured: count, required: 0 });
    } else if (r.kind === "printable") {
      try {
        const p = await workspace.printCheck({ profile: opts.printProfile ?? "bambu-x1c", material: opts.material ?? "pla", minWallMm: 2 });
        rows.push({ id: r.id, requirement: r.text, status: p.summary.errors > 0 ? "fail" : "pass", measured: p.summary, required: "no print errors" });
      } catch (error) {
        rows.push({ id: r.id, requirement: r.text, status: "unverified", note: (error as Error).message });
      }
    } else {
      rows.push({
        id: r.id,
        requirement: r.text,
        status: "unverified",
        note: "the model must encode this as a KML assert or a human must review it",
      });
    }
  }
  return rows;
}

export function providerFromEnv(model?: string): ChatProvider {
  return OpenAIConfigFromEnv(model);
}

/** The autonomous loop. All CAD work is performed by the shared headless
 * workspace tools; this class only plans, budgets and verifies. */
export class AutonomousAgent {
  private readonly maxIterations: number;
  private readonly maxTokens: number;
  private readonly timeBudgetMs: number;

  constructor(private readonly opts: AgentOptions) {
    this.maxIterations = opts.maxIterations ?? 8;
    this.maxTokens = opts.maxTokens ?? 120_000;
    this.timeBudgetMs = opts.timeBudgetMs ?? 20 * 60_000;
  }

  async run(): Promise<AgentResult> {
    const { task, workspace, provider } = this.opts;
    const requirements = extractRequirements(task);
    const snap = await workspace.refresh();
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, proxyMessages: 0 };
    const transcript: AgentResult["transcript"] = [];
    let lastModelReport: { asserts?: { ok: boolean; text: string; value?: unknown }[]; exports?: unknown[]; renders?: unknown[] } = {};
    let validation: ValidationReport | undefined;
    let final = false;
    let status: AgentResult["status"] = "not_converged";
    let error: AgentResult["error"] | undefined;
    let checkpoint: string | undefined;
    let checkpointed = false;
    const started = Date.now();
    const signatures = new Map<string, number>();
    const tools = toolsForModel();

    const system = [
      "You are Kreoda's autonomous CAD engineer. You operate a real OCCT B-Rep kernel through 5 tools.",
      "Rules:",
      "- Use KML for all modeling. Never emit mesh vertices or claim measurements you did not query.",
      "- Include mandatory asserts in the same model call. A failed assert rolls back the transaction.",
      "- Prefer one model call with all operations; use inspect only when a selector or requirement is uncertain.",
      "- For edits, use a small KML script with `set name.param = value` against the existing project.",
      "- Finish only after validation/asserts pass. Then write FINAL and a one-line compliance summary.",
      "",
      specText("workflow"),
      "",
      'KML primitives: box(width,depth,height), cylinder(radius,height), sphere(radius). Use spec topic "kml" for the full language.',
      'Use spec topic "assertions" for deterministic checks. Start with this KML form:',
      specText("assertions"),
      "",
      specText("limits"),
    ].join("\n");
    const messages: ChatMessage[] = [
      { role: "system", content: system },
      {
        role: "user",
        content: [
          `TASK: ${task}`,
          `PROJECT: ${workspace.projectPath ?? "(new)"} · revision ${snap.revision} · bodies ${snap.features.filter((f) => f.bodyTip).length}`,
          `REQUIREMENTS EXTRACTED DETERMINISTICALLY: ${JSON.stringify(requirements.map((r) => ({ id: r.id, kind: r.kind, values: r.values, text: r.text })))}`,
          `BUDGET: max ${this.maxIterations} iterations, ${this.maxTokens} tokens, ${Math.round(this.timeBudgetMs / 60000)} minutes.`,
          "Start with the model tool. Remember: KML is Z-up; box(width, depth, height).",
        ].join("\n"),
      },
    ];

    for (let iteration = 1; iteration <= this.maxIterations; iteration++) {
      if (Date.now() - started > this.timeBudgetMs) {
        status = "budget_exhausted";
        break;
      }
      if (usage.totalTokens > this.maxTokens) {
        status = "budget_exhausted";
        break;
      }
      this.opts.onEvent?.({ iteration, type: "provider", detail: { messages: messages.length } });
      let reply;
      try {
        reply = await provider.chat(messages, tools);
      } catch (e) {
        error = { code: "AGENT_PROVIDER", message: (e as Error).message };
        status = "provider_error";
        break;
      }
      if (reply.usage) {
        usage.promptTokens += reply.usage.promptTokens ?? 0;
        usage.completionTokens += reply.usage.completionTokens ?? 0;
        usage.totalTokens += reply.usage.totalTokens ?? 0;
      } else {
        usage.totalTokens += proxyTokens(messages.map((m) => m.content).join("\n")) + proxyTokens(reply.content);
      }
      if (reply.toolCalls.length === 0) {
        const fallback = extractKmlBlock(reply.content);
        if (fallback) reply.toolCalls.push({ id: `fallback_${iteration}`, type: "function", function: { name: "model", arguments: JSON.stringify({ script: fallback, analyze: true }) } });
      }
      const assistant: ChatMessage = {
        role: "assistant",
        content: reply.content,
        ...(reply.toolCalls.length > 0
          ? { tool_calls: reply.toolCalls }
          : {}),
      };
      messages.push(assistant);
      transcript.push({
        role: "assistant",
        content: reply.content,
        ...(reply.toolCalls.length ? { toolCalls: reply.toolCalls.map((t) => ({ name: t.function.name, args: t.function.arguments })) } : {}),
      });
      if (reply.toolCalls.length === 0) {
        if (/\bFINAL\b/i.test(reply.content)) {
          final = true;
          status = "completed";
          break;
        }
        messages.push({ role: "user", content: "Call a tool now, or write FINAL if the task is complete and validated." });
        continue;
      }
      for (const call of reply.toolCalls) {
        const sig = createHash("sha1").update(`${call.function.name}:${call.function.arguments}`).digest("hex");
        const count = (signatures.get(sig) ?? 0) + 1;
        signatures.set(sig, count);
        let result: unknown;
        if (count >= 3) {
          result = { error: { code: "AGENT_LOOP", message: "identical call repeated; change approach or finish" } };
        } else {
          try {
            const args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
            if (call.function.name === "model" && !checkpointed && workspace.projectPath) {
              try {
                const cp = await workspace.checkpoint("agent-pre");
                checkpoint = cp.path;
              } catch {
                checkpoint = undefined;
              }
              checkpointed = true;
            }
            result = await executeTool(workspace, call.function.name, args);
            if (call.function.name === "model" && result && typeof result === "object") {
              const r = result as { asserts?: { ok: boolean; text: string; value?: unknown }[]; exports?: unknown[]; renders?: unknown[] };
              lastModelReport = r;
            }
          } catch (e) {
            const ex = e as { code?: string; message?: string; detail?: unknown };
            result = { error: { code: ex.code ?? "TOOL_FAILED", message: ex.message ?? String(e), detail: ex.detail } };
          }
        }
        const text = JSON.stringify(result);
        const clipped = text.length > 24_000 ? `${text.slice(0, 24_000)}…TRUNCATED` : text;
        messages.push({ role: "tool", tool_call_id: call.id, content: clipped });
        transcript.push({ role: "tool", content: clipped });
        usage.proxyMessages += proxyTokens(clipped);
        this.opts.onEvent?.({ iteration, type: "tool", detail: { name: call.function.name, result: text.slice(0, 400) } });
      }
      if (iteration === this.maxIterations) status = "budget_exhausted";
    }

    if (workspace.transactionId) {
      try {
        await workspace.rollbackTransaction();
      } catch {
        /* reported below */
      }
    }
    try {
      validation = await workspace.validate({ includeThickness: true });
    } catch (e) {
      validation = undefined;
      if (!error) error = { code: "AGENT_VALIDATION", message: (e as Error).message };
    }
    const compliance = validation ? await evaluateRequirements(requirements, workspace, validation, { printProfile: this.opts.printProfile, material: this.opts.material }) : [];
    let finalCheckpoint: string | undefined;
    try {
      if (workspace.projectPath) finalCheckpoint = (await workspace.checkpoint("agent-final")).path;
    } catch {
      finalCheckpoint = undefined;
    }
    const ok = status === "completed" && Boolean(validation?.ok) && compliance.every((c) => c.status !== "fail");
    const result: AgentResult = {
      ok,
      status: status === "completed" && !ok ? "not_converged" : status,
      iterations: Math.min(this.maxIterations, transcript.filter((t) => t.role === "assistant").length),
      usage,
      requirements,
      compliance,
      asserts: lastModelReport.asserts ?? [],
      ...(validation
        ? { validation: { ok: validation.ok, errors: validation.findings.filter((f) => f.severity === "error").length, warnings: validation.findings.filter((f) => f.severity === "warning").length, findings: validation.findings.slice(0, 30) } }
        : {}),
      artifacts: {
        exports: lastModelReport.exports ?? [],
        renders: lastModelReport.renders ?? [],
        ...(checkpoint || finalCheckpoint ? { checkpoint: finalCheckpoint ?? checkpoint } : {}),
      },
      transcript,
      ...(error ? { error } : {}),
    };
    if (workspace.projectPath) {
      await writeFile(`${workspace.projectPath}.agent.json`, JSON.stringify({ task, requirements, result, finishedAt: new Date().toISOString() }, null, 2), "utf8").catch(() => undefined);
    }
    return result;
  }
}

async function executeTool(workspace: Workspace, name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "model": {
      const script = String(args["script"] ?? "");
      if (!script) throw Object.assign(new Error("model needs script"), { code: "BAD_PARAMS" });
      const report = await workspace.evaluate(script, {
        incremental: args["incremental"] === true,
        strict: args["strict"] !== false,
        save: args["save"] !== false,
        verifyExports: true,
      });
      const warnings = [...report.warnings];
      if (report.ok && report.asserts.length === 0) {
        warnings.push("No KML asserts executed. Use spec topic assertions for examples.");
      }
      if (report.staged) warnings.push("Staged. Commit still pending.");
      return {
        ok: report.ok,
        committed: report.committed,
        ...(report.staged ? { staged: true } : {}),
        revision: report.revision,
        asserts: report.asserts,
        symbols: report.symbols,
        warnings,
        exports: report.exports.map((e) => ({ path: e.path, format: e.format, ok: e.verification?.ok, failed: e.verification?.checks.filter((c) => !c.ok) })),
        renders: report.renders,
        error: report.error,
        diagnostics: report.compile.diagnostics.filter((d) => d.severity === "error"),
      };
    }
    case "inspect": {
      const result = await workspace.inspect(String(args["method"] ?? "summary"), (args["params"] as Record<string, unknown>) ?? {});
      const text = JSON.stringify(result);
      return text.length > 30_000 ? { truncated: true, text: text.slice(0, 30_000) } : result;
    }
    case "transaction": {
      const action = String(args["action"] ?? "status");
      if (action === "begin") return workspace.beginTransaction(typeof args["label"] === "string" ? args["label"] : undefined);
      if (action === "commit") return workspace.commitTransaction();
      if (action === "rollback") return workspace.rollbackTransaction();
      if (action === "undo") return workspace.undo();
      if (action === "redo") return workspace.redo();
      if (action === "checkpoint") return workspace.checkpoint(typeof args["label"] === "string" ? args["label"] : "agent");
      if (action === "status") return { revision: (await workspace.refresh()).revision, transactionId: workspace.transactionId };
      throw Object.assign(new Error(`unsupported transaction action ${action}`), { code: "BAD_PARAMS" });
    }
    case "export": {
      const out: Record<string, unknown> = {};
      if (typeof args["format"] === "string" && typeof args["path"] === "string") {
        out["export"] = await workspace.export(args["format"], args["path"], args["verify"] !== false);
      }
      if (typeof args["render"] === "string") {
        out["render"] = await workspace.render(args["render"], { views: (Array.isArray(args["views"]) ? args["views"] : ["iso"]) as never, width: 1200, height: 900 });
      }
      if (typeof args["blueprint"] === "string") out["blueprint"] = await workspace.render(args["blueprint"], { blueprint: true });
      return out;
    }
    case "spec":
      return specText(typeof args["topic"] === "string" ? args["topic"] : undefined);
    default:
      throw Object.assign(new Error(`unknown tool ${name}`), { code: "BAD_PARAMS" });
  }
}

function toolsForModel(): unknown[] {
  return [
    { name: "model", description: "Run a complete KML program atomically.", parameters: { type: "object", properties: { script: { type: "string" }, incremental: { type: "boolean" }, strict: { type: "boolean" }, analyze: { type: "boolean" } }, required: ["script"] } },
    { name: "inspect", description: "Query B-Rep facts.", parameters: { type: "object", properties: { method: { type: "string" }, params: { type: "object" } }, required: ["method"] } },
    { name: "transaction", description: "Checkpoint/undo/redo/transaction.", parameters: { type: "object", properties: { action: { type: "string" }, label: { type: "string" } }, required: ["action"] } },
    { name: "export", description: "Export/render.", parameters: { type: "object", properties: { format: { type: "string" }, path: { type: "string" }, render: { type: "string" }, blueprint: { type: "string" }, views: { type: "array", items: { type: "string" } } } } },
    { name: "spec", description: "Documentation topic.", parameters: { type: "object", properties: { topic: { type: "string" } } } },
  ];
}

function extractKmlBlock(text: string): string | null {
  const fence = text.match(/```(?:kml)?\s*\n([\s\S]*?)```/i);
  if (fence?.[1]?.includes("box(") || fence?.[1]?.includes("=")) return fence[1].trim();
  if (/^\s*(?:kml\s+1|units\s*\(|\w+\s*=)/m.test(text)) return text.trim();
  return null;
}

export function __testToolSchemaTokens(): number {
  return toolSchemaProxyTokens();
}
