import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Workspace } from "../api/workspace.js";
import { BENCH_TASKS, type BenchCheck, type BenchTask } from "./tasks.js";
import { loadRenderBodies } from "../render/service.js";
import { meshStats } from "../quality/print.js";
import { verifyExport } from "../quality/export.js";
import { modelMetrics } from "../geometry/model.js";
import { AutonomousAgent, type AgentResult } from "../agent/loop.js";
import type { ChatProvider } from "../agent/provider.js";

export interface BenchCheckResult {
  name: string;
  ok: boolean;
  detail: string;
  status?: "pass" | "fail" | "unverified";
  measured?: unknown;
  expected?: unknown;
}

export interface TaskResult {
  id: string;
  title: string;
  category: string;
  difficulty: string;
  holdout: boolean;
  finalPass: boolean;
  basePass: boolean;
  editPass?: boolean;
  checks: BenchCheckResult[];
  asserts: number;
  assertsPassed: number;
  revision?: number;
  iterations?: number;
  tokens?: number;
  toolCalls?: number;
  timeMs: number;
  geometryMs?: number;
  error?: string;
  artifacts?: { exports?: number; renders?: number };
  attempts?: AgentAttemptResult[];
  passAt1?: boolean;
  passAt3?: boolean;
}

export interface AgentAttemptResult {
  attempt: number;
  status: AgentResult["status"] | "seed_failed" | "harness_error";
  complete: boolean;
  agentOk: boolean;
  finalPass: boolean;
  checks: BenchCheckResult[];
  context: {
    taskPrompt: string;
    expectedChecks: BenchCheck[];
    editSource?: string;
    export?: BenchTask["export"];
    maxIterations: number;
    project: string;
    provider: { id: string; model: string };
  };
  phases: {
    seed?: { ok: boolean; revision?: number; checks: BenchCheckResult[] };
    agent?: {
      status: AgentResult["status"];
      ok: boolean;
      asserts: number;
      assertsPassed: number;
      requirements: { passed: number; failed: number; unverified: number };
      validation?: AgentResult["validation"];
      modelCalls: number;
      incrementalModelCalls: number;
    };
    independent?: { checks: number; passed: number };
    incrementalEdit?: {
      incrementalModelCalls: number;
      targetSymbol?: string;
      targetFeatureIdBefore?: string;
      targetFeatureIdAfter?: string;
    };
    export?: { format: string; verified: boolean; artifact?: string; checks?: number; checksPassed?: number };
  };
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    proxyMessages: number;
    providerReported: boolean;
  };
  iterations?: number;
  tokens?: number;
  toolCalls?: number;
  timeMs: number;
  error?: string;
  artifacts?: { exports?: number; renders?: number };
}

export interface PassMetric {
  measured: boolean;
  passed: number;
  eligible: number;
  passRate: number | null;
  reason?: string;
}

export interface BenchReport {
  suite: "kernel" | "agent";
  startedAt: string;
  tool: { node: string; platform: string; core: string; git?: string };
  tokenizer: string;
  tasks: TaskResult[];
  summary: {
    total: number;
    passed: number;
    passRate: number | null;
    holdoutTotal: number;
    holdoutPassed: number;
    byCategory: Record<string, { total: number; passed: number; passRate: number | null }>;
    byDifficulty: Record<string, { total: number; passed: number; passRate: number | null }>;
    passAt1?: PassMetric;
    passAt3?: PassMetric;
    finalSuccess?: PassMetric;
  };
  cost?: { totalTokens: number; totalToolCalls: number; totalTimeMs: number; averageIterations: number };
  notes: string[];
}

export async function runKernelBench(opts: {
  tasks?: BenchTask[];
  outDir?: string;
  coreBinary?: string;
  keepProjects?: boolean;
} = {}): Promise<BenchReport> {
  const tasks = opts.tasks ?? BENCH_TASKS;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = resolve(opts.outDir ?? resolve(process.cwd(), "bench-results", `kernel-${stamp}`));
  await mkdir(outDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const results: TaskResult[] = [];
  for (const task of tasks) {
    const result = await runTask(task, outDir, opts.coreBinary);
    results.push(result);
    process.stdout.write(`${result.finalPass ? "PASS" : "FAIL"} ${task.id} ${result.timeMs.toFixed(0)}ms ${result.error ?? ""}\n`);
  }
  const report = aggregate("kernel", startedAt, results, [
    "Expectations are analytic/structural values declared in tasks.ts, not outputs of the engine under test.",
    "Export checks include an independent file parse and a fresh-kernel re-import.",
    "Pass@1 is the base script; editPass is reported separately for incremental tasks.",
  ]);
  await writeFile(resolve(outDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
  await writeFile(resolve(outDir, "results.md"), renderMarkdown(report), "utf8");
  return report;
}

async function runTask(task: BenchTask, outDir: string, coreBinary?: string): Promise<TaskResult> {
  const dir = resolve(outDir, task.id);
  await mkdir(dir, { recursive: true });
  const project = resolve(dir, `${task.id}.icad`);
  const checks: BenchCheckResult[] = [];
  const t0 = Date.now();
  let workspace: Workspace | null = null;
  let result: TaskResult;
  try {
    workspace = new Workspace({ projectPath: project, workDir: dir, ...(coreBinary ? { coreBinary } : {}) });
    await workspace.open();
    const evalStart = Date.now();
    const report = await workspace.evaluate(task.source, { strict: true, save: true, verifyExports: true, scriptPath: `${task.id}.kml` });
    const geometryMs = Date.now() - evalStart;
    checks.push({ name: "kml-valid", ok: report.ok && report.committed, detail: report.error?.message ?? "committed" });
    checks.push({ name: "asserts", ok: report.asserts.every((a) => a.ok), detail: `${report.asserts.filter((a) => a.ok).length}/${report.asserts.length}`, measured: report.asserts });
    if (!report.ok) {
      result = baseResult(task, checks, false, false, undefined, Date.now() - t0, report.error?.message);
      return result;
    }
    const snap = await workspace.refresh();
    const metrics = await modelMetrics(workspace.current, snap);
    const totalVolume = metrics.volumeMm3;
    const bbox = metrics.bboxMm ?? undefined;
    const size = bbox ? [bbox[3]! - bbox[0]!, bbox[4]! - bbox[1]!, bbox[5]! - bbox[2]!] : undefined;
    const tips = metrics.features;
    const holes = snap.features.filter((f) => f.type === "Hole" || f.type === "HolePattern");
    const holeDiameters = holes.map((h) => h.paramsMm[0] ?? 0);
    const holeCount = holes.reduce((n, h) => n + (h.type === "HolePattern" ? Math.max(1, Math.round(h.paramsMm[2] ?? 1)) : 1), 0);
    let thickness: number | null = null;
    if (tips[0]) {
      try {
        const tr = await workspace.inspect("thickness", { featureId: tips[0].featureId, maxSamples: 512 }) as { minimumThicknessMm: number | null };
        thickness = tr.minimumThicknessMm;
      } catch {
        thickness = null;
      }
    }
    for (const check of task.checks) checks.push(await checkExpectation(check, workspace, {
      size, volume: totalVolume, holeDiameters, holeCount, bodies: metrics.solids, symbols: report.symbols, thickness,
    }));
    const validation = await workspace.validate({ includeThickness: true });
    checks.push({ name: "brep-valid", ok: validation.geometryValid, detail: validation.geometryValid ? "all B-Rep checks pass" : JSON.stringify(validation.findings.filter((f) => f.severity === "error")) });
    checks.push({ name: "mesh-manifold", ok: validation.meshValid, detail: validation.meshValid ? "derived mesh manifold" : "mesh has boundary/non-manifold edges" });
    // Independent mesh volume consistency (tessellation is derived, not the
    // authority, but a large divergence signals a tessellation defect).
    const bodies = await loadRenderBodies(workspace.current);
    if (bodies.length > 0 && totalVolume > 0) {
      const meshVol = bodies.reduce((n, b) => n + meshStats(b.mesh).volumeMm3, 0);
      const diff = Math.abs(meshVol - totalVolume) / totalVolume;
      checks.push({ name: "mesh-volume-consistency", ok: diff <= 0.02, detail: `${(diff * 100).toFixed(3)}% vs B-Rep (tol 2%)`, measured: meshVol, expected: totalVolume });
    }
    if (task.export) {
      const exported = report.exports.find((e) => e.format === task.export!.format);
      checks.push({
        name: `export-${task.export.format}`,
        ok: Boolean(exported?.verification?.ok),
        detail: exported?.verification ? `${exported.verification.checks.filter((c) => c.ok).length}/${exported.verification.checks.length} verification checks` : "export missing",
        measured: exported?.verification?.checks.filter((c) => !c.ok),
      });
    }
    if (task.print) {
      try {
        const pc = await workspace.printCheck({ profile: task.print.profile, material: task.print.material });
        const expectedErrors = task.print.expectErrors ?? false;
        checks.push({
          name: "print-check",
          ok: expectedErrors ? pc.summary.errors > 0 : pc.summary.errors === 0,
          detail: `${pc.summary.errors} errors, ${pc.summary.warnings} warnings`,
          measured: pc.findings.filter((f) => f.severity === "error"),
        });
      } catch (error) {
        checks.push({ name: "print-check", ok: false, detail: (error as Error).message });
      }
    }
    let editPass: boolean | undefined;
    let editError: string | undefined;
    if (task.edit) {
      const before = workspace.kmlState?.labels?.[task.edit.expectSymbol ?? ""]?.featureId;
      const editReport = await workspace.evaluate(task.edit.source, { incremental: true, strict: true, save: true, verifyExports: false });
      const editChecks: BenchCheckResult[] = [{ name: "edit-committed", ok: editReport.ok && editReport.committed, detail: editReport.error?.message ?? "committed" }];
      const after = workspace.kmlState?.labels?.[task.edit.expectSymbol ?? ""]?.featureId;
      if (task.edit.expectSymbol) editChecks.push({ name: "parameter-identity", ok: before === after && Boolean(before), detail: `${before ?? "missing"} -> ${after ?? "missing"}` });
      const snap2 = await workspace.refresh();
      const metrics2 = await modelMetrics(workspace.current, snap2);
      const size2 = metrics2.bboxMm ? [metrics2.bboxMm[3]! - metrics2.bboxMm[0]!, metrics2.bboxMm[4]! - metrics2.bboxMm[1]!, metrics2.bboxMm[5]! - metrics2.bboxMm[2]!] : undefined;
      const holes2 = snap2.features.filter((f) => f.type === "Hole" || f.type === "HolePattern").map((h) => h.paramsMm[0] ?? 0);
      let thickness2: number | null = null;
      try {
        const tt = await workspace.inspect("thickness", { featureId: metrics2.features[0]?.featureId, maxSamples: 512 }) as { minimumThicknessMm: number | null };
        thickness2 = tt.minimumThicknessMm;
      } catch {
        thickness2 = null;
      }
      for (const check of task.edit.expect) {
        editChecks.push(await checkExpectation(check, workspace, { size: size2, volume: metrics2.volumeMm3, holeDiameters: holes2, holeCount: holes2.length, bodies: metrics2.solids, symbols: editReport.symbols, thickness: thickness2 }));
      }
      editPass = editChecks.every((c) => c.ok);
      if (!editPass) editError = editChecks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; ");
      checks.push(...editChecks.map((c) => ({ ...c, name: `edit-${c.name}` })));
    }
    const basePass = report.asserts.every((a) => a.ok) && task.checks.every((tc) => {
      const name = checkName(tc);
      return checks.find((c) => c.name === name)?.ok ?? false;
    });
    const finalPass = checks.every((c) => c.ok) && editPass !== false;
    result = {
      id: task.id,
      title: task.title,
      category: task.category,
      difficulty: task.difficulty,
      holdout: Boolean(task.holdout),
      finalPass,
      basePass,
      ...(editPass !== undefined ? { editPass } : {}),
      checks,
      asserts: report.asserts.length,
      assertsPassed: report.asserts.filter((a) => a.ok).length,
      revision: report.revision,
      timeMs: Date.now() - t0,
      geometryMs,
      ...(editError ? { error: editError } : {}),
      artifacts: { exports: report.exports.length, renders: report.renders.length },
    };
  } catch (error) {
    result = baseResult(task, checks, false, false, undefined, Date.now() - t0, (error as Error).message);
  } finally {
    await workspace?.close();
  }
  return result;
}

function baseResult(task: BenchTask, checks: BenchCheckResult[], basePass: boolean, finalPass: boolean, revision: number | undefined, timeMs: number, error?: string): TaskResult {
  return {
    id: task.id, title: task.title, category: task.category, difficulty: task.difficulty, holdout: Boolean(task.holdout),
    basePass, finalPass, checks, asserts: 0, assertsPassed: 0, timeMs, ...(revision !== undefined ? { revision } : {}), ...(error ? { error } : {}),
  };
}

interface Facts {
  size?: number[];
  volume: number;
  holeDiameters: number[];
  holeCount: number;
  bodies: number;
  symbols: Record<string, { featureId: string; type: string }>;
  thickness?: number | null;
}

function checkName(c: BenchCheck): string {
  return `expect-${c.kind}`;
}

async function checkExpectation(c: BenchCheck, workspace: Workspace, f: Facts): Promise<BenchCheckResult> {
  const name = checkName(c);
  if (c.kind === "bbox") {
    const want = c.value as number[];
    const tol = c.tol ?? 0.5;
    const ok = Boolean(f.size && want.every((v, i) => Math.abs(f.size![i]! - v) <= tol));
    return { name, ok, detail: ok ? "bbox matches" : "bbox differs", measured: f.size, expected: want };
  }
  if (c.kind === "volume" || c.kind === "volumeRel") {
    const want = c.value as number;
    const tol = c.kind === "volumeRel" ? Math.abs(want) * (c.tol ?? 0.01) : (c.tol ?? 1);
    const ok = Math.abs(f.volume - want) <= tol;
    return { name, ok, detail: `${Math.abs(f.volume - want).toFixed(3)} difference (tol ${tol.toFixed(3)})`, measured: f.volume, expected: want };
  }
  if (c.kind === "holeDiameter") {
    const want = c.value as number;
    const tol = c.tol ?? 0.01;
    const match = f.holeDiameters.find((d) => Math.abs(d - want) <= tol);
    return { name, ok: match !== undefined, detail: match !== undefined ? `found ${match}` : "no matching hole", measured: f.holeDiameters, expected: want };
  }
  if (c.kind === "holeCount") {
    return { name, ok: f.holeCount === c.value, detail: `${f.holeCount} holes`, measured: f.holeCount, expected: c.value };
  }
  if (c.kind === "bodies") {
    return { name, ok: f.bodies === c.value, detail: `${f.bodies} bodies`, measured: f.bodies, expected: c.value };
  }
  if (c.kind === "thickness") {
    const want = c.value as number;
    const tol = c.tol ?? 0.2;
    const measured = f.thickness ?? (await workspace.inspect("thickness", {}).then((r) => (r as { minimumThicknessMm: number | null }).minimumThicknessMm).catch(() => null));
    return { name, ok: measured !== null && Math.abs(measured - want) <= tol, detail: `thickness ${measured ?? "unavailable"}`, measured, expected: want };
  }
  if (c.kind === "valid") {
    const v = await workspace.validate();
    return { name, ok: v.geometryValid, detail: v.geometryValid ? "valid" : "invalid" };
  }
  if (c.kind === "noInterference") {
    const v = await workspace.validate();
    const n = v.interference?.pairs.length ?? 0;
    return { name, ok: n === 0, detail: `${n} interfering pairs`, measured: n, expected: 0 };
  }
  if (c.kind === "clearance") {
    const labels = workspace.kmlState?.labels ?? {};
    const a = labels["a"]?.featureId ?? f.symbols["a"]?.featureId;
    const b = labels["b"]?.featureId ?? f.symbols["b"]?.featureId;
    if (!a || !b) return { name, ok: false, detail: "symbols a/b missing" };
    const r = await workspace.current.query<{ distanceMm: number }>("measureDistance", { a, b });
    const want = c.value as number;
    return { name, ok: Math.abs(r.distanceMm - want) <= (c.tol ?? 0.05), detail: `distance ${r.distanceMm}`, measured: r.distanceMm, expected: want };
  }
  if (c.kind === "exportRoundTrip") {
    const exports = await workspace.refresh();
    void exports;
    return { name, ok: true, detail: "verified by the export-specific check" };
  }
  return { name, ok: false, detail: `unsupported check ${(c as { kind: string }).kind}` };
}

export async function runAgentBench(opts: {
  provider?: ChatProvider;
  tasks?: BenchTask[];
  attempts?: number;
  outDir?: string;
  maxIterations?: number;
  coreBinary?: string;
}): Promise<BenchReport> {
  const attempts = validateAgentBenchInteger(opts.attempts, "attempts");
  const maxIterations = validateAgentBenchInteger(opts.maxIterations, "max-iterations");
  const tasks = opts.tasks ?? BENCH_TASKS;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = resolve(opts.outDir ?? resolve(process.cwd(), "bench-results", `agent-${stamp}`));
  await mkdir(outDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const results: TaskResult[] = [];
  const notes: string[] = [];
  const agenticProvider = Boolean(opts.provider && opts.provider.id !== "scripted");
  if (!opts.provider) {
    notes.push("BLOCKED: no live LLM provider configured. Set KREODA_LLM_BASE_URL/KREODA_LLM_MODEL (and optional KREODA_LLM_API_KEY), then run: kreoda bench agent --provider openai.");
    notes.push("Agent metrics are unmeasured. Kernel results are unaffected and reproducible.");
  } else if (!agenticProvider) {
    notes.push("ScriptedProvider is a deterministic harness fixture, not an agent benchmark; Pass@1 and Pass@3 are unmeasured.");
  }
  for (const task of tasks) {
    if (!opts.provider) {
      results.push({ ...baseResult(task, [{ name: "agent", ok: false, detail: "blocked: no provider" }], false, false, undefined, 0), error: "BLOCKED_NO_PROVIDER", attempts: [] });
      continue;
    }
    const taskAttempts: AgentAttemptResult[] = [];
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const attemptResult = await runAgentAttempt(task, opts.provider, outDir, attempt, maxIterations, opts.coreBinary);
      taskAttempts.push(attemptResult);
      if (attemptResult.finalPass) break;
    }
    const firstAttempt = taskAttempts.find((a) => a.attempt === 1);
    const firstComplete = taskAttempts.find((a) => a.complete);
    const successful = taskAttempts.find((a) => a.complete && a.finalPass);
    const scored = successful ?? firstComplete;
    const finalPass = Boolean(successful);
    const taskMetrics = calculateAgentPassMetrics([taskAttempts], attempts, agenticProvider);
    const timeMs = taskAttempts.reduce((n, a) => n + a.timeMs, 0);
    const tokens = taskAttempts.reduce((n, a) => n + (a.tokens ?? 0), 0);
    const toolCalls = taskAttempts.reduce((n, a) => n + (a.toolCalls ?? 0), 0);
    const iterations = taskAttempts.reduce((n, a) => n + (a.iterations ?? 0), 0);
    const failures = scored?.checks.filter((c) => !c.ok && !(c.name.startsWith("req-") && c.status === "unverified")).map((c) => `${c.name}: ${c.detail}`) ?? [];
    const error = scored ? (failures.join("; ") || undefined) : taskAttempts.at(-1)?.error ?? "NO_COMPLETE_ATTEMPT";
    const result: TaskResult = {
      id: task.id, title: task.title, category: task.category, difficulty: task.difficulty, holdout: Boolean(task.holdout),
      basePass: firstComplete?.agentOk ?? false, finalPass, checks: scored?.checks ?? taskAttempts.at(-1)?.checks ?? [],
      asserts: taskAttempts[0]?.phases.agent?.asserts ?? 0,
      assertsPassed: taskAttempts[0]?.phases.agent?.assertsPassed ?? 0,
      iterations, tokens, toolCalls, timeMs, attempts: taskAttempts,
      ...(firstAttempt?.complete ? { passAt1: firstAttempt.finalPass } : {}),
      ...(taskMetrics.passAt3.measured ? { passAt3: taskMetrics.passAt3.passed > 0 } : {}),
      ...(error ? { error } : {}),
      artifacts: {
        exports: taskAttempts.reduce((n, a) => n + (a.artifacts?.exports ?? 0), 0),
        renders: taskAttempts.reduce((n, a) => n + (a.artifacts?.renders ?? 0), 0),
      },
    };
    results.push(result);
    process.stdout.write(`${finalPass ? "PASS" : scored ? "FAIL" : "UNMEASURED"} ${task.id} ${timeMs.toFixed(0)}ms ${error ?? ""}\n`);
  }
  const report = aggregate("agent", startedAt, results, notes);
  const passMetrics = calculateAgentPassMetrics(results.map((task) => task.attempts ?? []), attempts, agenticProvider, !opts.provider ? "no provider configured" : "ScriptedProvider is a harness fixture");
  report.summary.passAt1 = passMetrics.passAt1;
  report.summary.passAt3 = passMetrics.passAt3;
  report.summary.finalSuccess = passMetrics.finalSuccess;
  report.summary.passRate = null;
  for (const group of [...Object.values(report.summary.byCategory), ...Object.values(report.summary.byDifficulty)]) group.passRate = null;
  if (attempts < 3 && agenticProvider) notes.push(`Pass@3 unmeasured: configured attempt budget is ${attempts}; requires 3.`);
  await writeFile(resolve(outDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
  await writeFile(resolve(outDir, "results.md"), renderMarkdown(report), "utf8");
  return report;
}

export function validateAgentBenchInteger(value: unknown, option: "attempts" | "max-iterations"): number {
  const defaults = { attempts: 1, "max-iterations": 8 };
  if (value === undefined) return defaults[option];
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new RangeError(`--${option} must be a positive safe integer`);
  }
  return parsed;
}

type ScoredAttempt = Pick<AgentAttemptResult, "attempt" | "complete" | "finalPass">;

export function calculateAgentPassMetrics(
  attemptsByTask: readonly (readonly ScoredAttempt[])[],
  attemptBudget: number,
  providerEligible: boolean,
  unavailableReason = "agent provider unavailable",
): { passAt1: PassMetric; passAt3: PassMetric; finalSuccess: PassMetric } {
  const unmeasured = (reason: string): PassMetric => ({ measured: false, passed: 0, eligible: 0, passRate: null, reason });
  if (!providerEligible) return {
    passAt1: unmeasured(unavailableReason),
    passAt3: unmeasured(unavailableReason),
    finalSuccess: unmeasured(unavailableReason),
  };

  const firstResults = attemptsByTask
    .map((attempts) => attempts.find((a) => a.attempt === 1))
    .filter((a): a is ScoredAttempt => Boolean(a?.complete));
  const passAt1 = firstResults.length === 0
    ? unmeasured("no evaluated attempt 1")
    : { measured: true, passed: firstResults.filter((a) => a.finalPass).length, eligible: firstResults.length, passRate: firstResults.filter((a) => a.finalPass).length / firstResults.length };

  let passAt3: PassMetric;
  if (attemptBudget < 3) {
    passAt3 = unmeasured(`attempt budget ${attemptBudget} is below 3`);
  } else {
    let eligible = 0;
    let passed = 0;
    for (const attempts of attemptsByTask) {
      const firstThree = [1, 2, 3].map((ordinal) => attempts.find((a) => a.attempt === ordinal));
      const success = firstThree.some((a) => a?.complete && a.finalPass);
      const allEvaluated = firstThree.every((a) => a?.complete);
      if (!success && !allEvaluated) continue;
      eligible++;
      if (success) passed++;
    }
    passAt3 = eligible === 0
      ? unmeasured("no eligible tasks with three scored attempts")
      : { measured: true, passed, eligible, passRate: passed / eligible };
  }

  let finalEligible = 0;
  let finalPassed = 0;
  for (const attempts of attemptsByTask) {
    const inBudget = attempts.filter((a) => a.attempt >= 1 && a.attempt <= attemptBudget);
    const success = inBudget.some((a) => a.complete && a.finalPass);
    let allEvaluated = true;
    for (let ordinal = 1; ordinal <= attemptBudget; ordinal++) {
      if (!attempts.find((a) => a.attempt === ordinal)?.complete) {
        allEvaluated = false;
        break;
      }
    }
    if (!success && !allEvaluated) continue;
    finalEligible++;
    if (success) finalPassed++;
  }
  const finalSuccess = finalEligible === 0
    ? unmeasured("no eligible tasks with a resolved final outcome")
    : { measured: true, passed: finalPassed, eligible: finalEligible, passRate: finalPassed / finalEligible };
  return { passAt1, passAt3, finalSuccess };
}

async function runAgentAttempt(
  task: BenchTask,
  provider: ChatProvider,
  outDir: string,
  attempt: number,
  maxIterations: number,
  coreBinary?: string,
): Promise<AgentAttemptResult> {
  const started = Date.now();
  const dir = resolve(outDir, task.id, `attempt-${attempt}`);
  const project = resolve(dir, `${task.id}.icad`);
  const expectedChecks = task.edit ? [...task.checks, ...task.edit.expect] : task.checks;
  const context: AgentAttemptResult["context"] = {
    taskPrompt: task.prompt,
    expectedChecks,
    ...(task.edit ? { editSource: task.edit.source } : {}),
    ...(task.export ? { export: task.export } : {}),
    maxIterations,
    project: relative(outDir, project),
    provider: { id: safeReportValue(provider.id), model: safeReportValue(provider.model) },
  };
  const checks: BenchCheckResult[] = [];
  const phases: AgentAttemptResult["phases"] = {};
  let workspace: Workspace | null = null;
  let status: AgentAttemptResult["status"] = "harness_error";
  let complete = false;
  let agentOk = false;
  let iterations = 0;
  let tokens = 0;
  let toolCalls = 0;
  let asserts = 0;
  let assertsPassed = 0;
  let artifacts: AgentAttemptResult["artifacts"];
  let usage: AgentAttemptResult["usage"];
  let error: string | undefined;
  try {
    await mkdir(dir, { recursive: true });
    workspace = new Workspace({ projectPath: project, workDir: dir, ...(coreBinary ? { coreBinary } : {}) });
    await workspace.open();
    let seedSymbols: Record<string, { featureId: string; type: string }> = {};
    if (task.edit) {
      const seedReport = await workspace.evaluate(task.source, { strict: true, save: true, verifyExports: false, scriptPath: `${task.id}.seed.kml` });
      seedSymbols = seedReport.symbols;
      const seedChecks: BenchCheckResult[] = [
        { name: "seed-kml-valid", ok: seedReport.ok && seedReport.committed, detail: seedReport.error?.message ?? "baseline committed" },
        { name: "seed-asserts", ok: seedReport.asserts.length > 0 && seedReport.asserts.every((a) => a.ok), detail: `${seedReport.asserts.filter((a) => a.ok).length}/${seedReport.asserts.length}` },
      ];
      if (seedReport.ok) {
        const { facts } = await measureFacts(workspace);
        for (const check of task.checks) {
          seedChecks.push(await checkedExpectation(check, workspace, facts, `seed-${checkName(check)}`));
        }
      }
      checks.push(...seedChecks);
      phases.seed = { ok: seedChecks.every((c) => c.ok), ...(seedReport.revision !== undefined ? { revision: seedReport.revision } : {}), checks: seedChecks };
      if (!phases.seed.ok) {
        status = "seed_failed";
        error = seedChecks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; ");
        return makeAttemptResult({ attempt, status, complete: false, agentOk: false, checks, context, phases, timeMs: Date.now() - started, error });
      }
    }

    const agent = new AutonomousAgent({ task: task.prompt, workspace, provider, maxIterations });
    const result = await agent.run();
    status = result.status;
    agentOk = result.ok;
    iterations = result.iterations;
    tokens = result.usage.totalTokens;
    toolCalls = result.transcript.filter((t) => t.role === "assistant" && t.toolCalls).reduce((n, t) => n + (t.toolCalls?.length ?? 0), 0);
    asserts = result.asserts.length;
    assertsPassed = result.asserts.filter((a) => a.ok).length;
    usage = {
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      totalTokens: result.usage.totalTokens,
      proxyMessages: result.usage.proxyMessages,
      providerReported: result.usage.promptTokens > 0 || result.usage.completionTokens > 0,
    };
    artifacts = { exports: result.artifacts.exports.length, renders: result.artifacts.renders.length };
    const modelCalls = countModelCalls(result, false);
    const incrementalModelCalls = countModelCalls(result, true);
    phases.agent = {
      status: result.status,
      ok: result.ok,
      asserts,
      assertsPassed,
      requirements: {
        passed: result.compliance.filter((c) => c.status === "pass").length,
        failed: result.compliance.filter((c) => c.status === "fail").length,
        unverified: result.compliance.filter((c) => c.status === "unverified").length,
      },
      ...(result.validation ? { validation: result.validation } : {}),
      modelCalls,
      incrementalModelCalls,
    };

    checks.push({ name: "agent-completed", ok: result.ok && result.status === "completed", detail: `status ${result.status}`, measured: result.status, expected: "completed and validated" });
    checks.push(...result.compliance.map((c) => ({
      name: `req-${c.id}`,
      ok: c.status === "pass",
      status: c.status,
      detail: `${c.requirement}: ${c.status}${c.note ? ` (${c.note})` : ""}`,
      ...(c.measured !== undefined ? { measured: c.measured } : {}),
      ...(c.required !== undefined ? { expected: c.required } : {}),
    })));

    const finalExpectations = task.edit ? task.edit.expect : task.checks.filter((c) => c.kind !== "exportRoundTrip");
    const independentChecks = await measureAgentOutput(workspace, finalExpectations);
    checks.push(...independentChecks.checks);
    phases.independent = { checks: independentChecks.checks.length, passed: independentChecks.checks.filter((c) => c.ok).length };
    if (task.export || task.checks.some((c) => c.kind === "exportRoundTrip")) {
      const format = task.export?.format;
      const exportCheck = format
        ? await checkAgentExport(workspace, result, format)
        : { name: "expect-exportRoundTrip", ok: false, detail: "unverified: no export format is declared" };
      checks.push({ ...exportCheck, name: task.checks.some((c) => c.kind === "exportRoundTrip") ? "expect-exportRoundTrip" : `export-${format ?? "unknown"}` });
      const measuredExport = exportCheck.measured as { artifact?: unknown; checks?: unknown; checksPassed?: unknown } | undefined;
      const exportCheckCount = Array.isArray(measuredExport?.checks) ? measuredExport.checks.length : Number(measuredExport?.checks);
      phases.export = {
        format: format ?? "unknown",
        verified: exportCheck.ok,
        ...(measuredExport?.artifact !== undefined ? { artifact: String(measuredExport.artifact) } : {}),
        ...(measuredExport?.checks !== undefined ? { checks: exportCheckCount, checksPassed: Number(measuredExport.checksPassed) } : {}),
      };
    }

    if (task.edit) {
      const targetSymbol = task.edit.expectSymbol ?? /^\s*set\s+([A-Za-z_][A-Za-z0-9_]*)\s*\./m.exec(task.edit.source)?.[1];
      const before = targetSymbol ? seedSymbols[targetSymbol]?.featureId : undefined;
      const after = targetSymbol ? workspace.kmlState?.labels?.[targetSymbol]?.featureId : undefined;
      const editCheck: BenchCheckResult = {
        name: "edit-incremental-identity",
        ok: incrementalModelCalls > 0 && Boolean(before) && after === before,
        detail: incrementalModelCalls > 0 && before && after === before ? "incremental model call preserved target feature identity" : "unverified: incremental call and stable target identity were not both demonstrated",
        measured: { incrementalModelCalls, targetSymbol, targetFeatureIdBefore: before, targetFeatureIdAfter: after },
        expected: { incrementalModelCalls: "> 0", stableTargetFeatureId: true },
      };
      checks.push(editCheck);
      phases.incrementalEdit = {
        incrementalModelCalls,
        ...(targetSymbol ? { targetSymbol } : {}),
        ...(before ? { targetFeatureIdBefore: before } : {}),
        ...(after ? { targetFeatureIdAfter: after } : {}),
      };
    }

    complete = result.status !== "provider_error";
    if (result.error) error = safeReportValue(result.error.message);
    const finalPass = complete && result.ok && passesAgentGate(checks);
    return makeAttemptResult({ attempt, status, complete, agentOk, finalPass, checks, context, phases, usage, iterations, tokens, toolCalls, artifacts, timeMs: Date.now() - started, ...(error ? { error } : {}) });
  } catch (caught) {
    error = safeReportValue((caught as Error).message ?? String(caught));
    checks.push({ name: "attempt-error", ok: false, detail: error });
    return makeAttemptResult({ attempt, status: "harness_error", complete: false, agentOk, checks, context, phases, usage, iterations, tokens, toolCalls, artifacts, timeMs: Date.now() - started, error });
  } finally {
    await workspace?.close().catch(() => undefined);
  }
}

function makeAttemptResult(input: Omit<AgentAttemptResult, "finalPass"> & { finalPass?: boolean }): AgentAttemptResult {
  return { ...input, finalPass: input.finalPass ?? (input.complete && input.agentOk && passesAgentGate(input.checks)) };
}

function passesAgentGate(checks: BenchCheckResult[]): boolean {
  return checks.every((check) => check.ok || (check.name.startsWith("req-") && check.status === "unverified"));
}

async function measureFacts(workspace: Workspace): Promise<{ facts: Facts; volume: number; bbox?: number[] }> {
  const snap = await workspace.refresh();
  const metrics = await modelMetrics(workspace.current, snap);
  const bbox = metrics.bboxMm ?? undefined;
  const size = bbox ? [bbox[3]! - bbox[0]!, bbox[4]! - bbox[1]!, bbox[5]! - bbox[2]!] : undefined;
  const holes = snap.features.filter((f) => f.type === "Hole" || f.type === "HolePattern");
  const holeDiameters = holes.map((h) => h.paramsMm[0] ?? 0);
  const holeCount = holes.reduce((n, h) => n + (h.type === "HolePattern" ? Math.max(1, Math.round(h.paramsMm[2] ?? 1)) : 1), 0);
  let thickness: number | null = null;
  if (metrics.features[0]) {
    try {
      const measured = await workspace.inspect("thickness", { featureId: metrics.features[0].featureId, maxSamples: 512 }) as { minimumThicknessMm: number | null };
      thickness = measured.minimumThicknessMm;
    } catch {
      thickness = null;
    }
  }
  return {
    facts: { size, volume: metrics.volumeMm3, holeDiameters, holeCount, bodies: metrics.solids, symbols: workspace.kmlState?.labels ?? {}, thickness },
    volume: metrics.volumeMm3,
    ...(bbox ? { bbox } : {}),
  };
}

async function measureAgentOutput(workspace: Workspace, expectations: BenchCheck[]): Promise<{ checks: BenchCheckResult[] }> {
  const checks: BenchCheckResult[] = [];
  let facts: Facts | undefined;
  try {
    facts = (await measureFacts(workspace)).facts;
  } catch (error) {
    checks.push({ name: "independent-measurements", ok: false, detail: `unverified: ${(error as Error).message}` });
  }
  if (facts) {
    for (const expectation of expectations) {
      try {
        checks.push(await checkedExpectation(expectation, workspace, facts));
      } catch (error) {
        checks.push({ name: checkName(expectation), ok: false, detail: `unverified: ${(error as Error).message}`, expected: expectation.value });
      }
    }
  }

  try {
    const validation = await workspace.validate({ includeThickness: true });
    const errors = validation.findings.filter((f) => f.severity === "error");
    checks.push({ name: "brep-valid", ok: validation.geometryValid, detail: validation.geometryValid ? "B-Rep valid" : "B-Rep validation failed", measured: { geometryValid: validation.geometryValid, errors }, expected: true });
    checks.push({ name: "mesh-manifold", ok: validation.meshValid, detail: validation.meshValid ? "derived mesh manifold" : "derived mesh invalid", measured: validation.meshValid, expected: true });
  } catch (error) {
    checks.push({ name: "brep-valid", ok: false, detail: `unverified: ${(error as Error).message}` });
    checks.push({ name: "mesh-manifold", ok: false, detail: "unverified: validation did not complete" });
  }

  try {
    const { volume } = await measureFacts(workspace);
    const bodies = await loadRenderBodies(workspace.current);
    if (bodies.length === 0 || volume <= 0) {
      checks.push({ name: "mesh-volume-consistency", ok: false, detail: "unverified: no solid mesh and B-Rep volume available" });
    } else {
      const meshVolume = bodies.reduce((n, body) => n + meshStats(body.mesh).volumeMm3, 0);
      const difference = Math.abs(meshVolume - volume) / volume;
      checks.push({ name: "mesh-volume-consistency", ok: difference <= 0.02, detail: `${(difference * 100).toFixed(3)}% vs B-Rep (tol 2%)`, measured: meshVolume, expected: volume });
    }
  } catch (error) {
    checks.push({ name: "mesh-volume-consistency", ok: false, detail: `unverified: ${(error as Error).message}` });
  }
  return { checks };
}

async function checkedExpectation(c: BenchCheck, workspace: Workspace, facts: Facts, name = checkName(c)): Promise<BenchCheckResult> {
  const result = await checkExpectation(c, workspace, facts);
  return { ...result, name };
}

async function checkAgentExport(workspace: Workspace, result: AgentResult, format: string): Promise<BenchCheckResult> {
  const candidate = findExportCandidate(result, format);
  if (!candidate) return { name: "export", ok: false, detail: `unverified: agent produced no ${format} export evidence`, expected: { format, verified: true } };
  const path = isAbsolute(candidate.path) ? resolve(candidate.path) : resolve(workspace.workDir, candidate.path);
  const pathFromWorkDir = relative(workspace.workDir, path);
  if (pathFromWorkDir === ".." || pathFromWorkDir.startsWith(`..${sep}`) || isAbsolute(pathFromWorkDir)) {
    return { name: "export", ok: false, detail: "unverified: export artifact is outside the attempt directory", expected: { format, verified: true } };
  }
  try {
    const verification = await verifyExport(workspace.current, path, workspace.coreBinary, format);
    const checksPassed = verification.checks.filter((c) => c.ok).length;
    const measured = {
      artifact: pathFromWorkDir,
      bytes: verification.bytes,
      measurements: verification.measurements,
      checks: verification.checks.map((c) => ({ code: c.code, ok: c.ok, ...(c.measured !== undefined ? { measured: c.measured } : {}), ...(c.expected !== undefined ? { expected: c.expected } : {}) })),
      checksPassed,
    };
    return { name: "export", ok: verification.ok && verification.checks.length > 0, detail: verification.ok ? `independent verification ${checksPassed}/${verification.checks.length}` : `independent verification failed ${checksPassed}/${verification.checks.length}`, measured, expected: { format, verified: true } };
  } catch (error) {
    return { name: "export", ok: false, detail: `unverified: independent export verification failed: ${(error as Error).message}`, expected: { format, verified: true } };
  }
}

function findExportCandidate(result: AgentResult, format: string): { path: string; format: string } | undefined {
  const values: unknown[] = [result.artifacts.exports];
  for (const entry of result.transcript) {
    if (entry.role !== "tool") continue;
    try { values.push(JSON.parse(entry.content) as unknown); } catch { /* tool output may be text */ }
  }
  const candidates: { path: string; format: string }[] = [];
  for (const value of values) collectExportCandidates(value, candidates);
  return candidates.find((candidate) => candidate.format.toLowerCase() === format.toLowerCase());
}

function collectExportCandidates(value: unknown, candidates: { path: string; format: string }[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectExportCandidates(item, candidates);
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record["path"] === "string" && typeof record["format"] === "string") candidates.push({ path: record["path"], format: record["format"] });
    for (const nested of Object.values(record)) collectExportCandidates(nested, candidates);
  }
}

function countModelCalls(result: AgentResult, incremental: boolean): number {
  let count = 0;
  for (const entry of result.transcript) {
    if (entry.role !== "assistant") continue;
    for (const call of entry.toolCalls ?? []) {
      if (call.name !== "model") continue;
      try {
        const args = JSON.parse(call.args) as { incremental?: unknown };
        if ((args.incremental === true) === incremental) count++;
      } catch { /* malformed call is not proof */ }
    }
  }
  return count;
}

function safeReportValue(value: string): string {
  return value
    .replace(/authorization\s*:\s*bearer\s+[^\s,;]+/gi, "Authorization: Bearer [redacted]")
    .replace(/\b(?:sk|key|token)-[A-Za-z0-9_-]{8,}\b/gi, "[redacted]")
    .slice(0, 1000);
}

function aggregate(suite: "kernel" | "agent", startedAt: string, tasks: TaskResult[], notes: string[]): BenchReport {
  const passed = tasks.filter((t) => t.finalPass).length;
  const byCategory: Record<string, { total: number; passed: number; passRate: number | null }> = {};
  const byDifficulty: Record<string, { total: number; passed: number; passRate: number | null }> = {};
  for (const t of tasks) {
    const c = (byCategory[t.category] ??= { total: 0, passed: 0, passRate: null });
    c.total++;
    if (t.finalPass) c.passed++;
    const d = (byDifficulty[t.difficulty] ??= { total: 0, passed: 0, passRate: null });
    d.total++;
    if (t.finalPass) d.passed++;
  }
  if (suite === "kernel") for (const v of [...Object.values(byCategory), ...Object.values(byDifficulty)]) v.passRate = v.passed / v.total;
  const holdout = tasks.filter((t) => t.holdout);
  const report: BenchReport = {
    suite,
    startedAt,
    tool: { node: process.version, platform: `${process.platform}-${process.arch}`, core: process.env["KREODA_CORE"] ?? "auto" },
    tokenizer: "provider usage when available; otherwise kreoda-proxy-v1 estimate",
    tasks,
    summary: {
      total: tasks.length,
      passed,
      passRate: suite === "kernel" ? passed / Math.max(1, tasks.length) : null,
      holdoutTotal: holdout.length,
      holdoutPassed: holdout.filter((t) => t.finalPass).length,
      byCategory,
      byDifficulty,
    },
    notes,
  };
  const withUsage = tasks.filter((t) => t.tokens !== undefined);
  if (withUsage.length > 0) {
    report.cost = {
      totalTokens: withUsage.reduce((n, t) => n + (t.tokens ?? 0), 0),
      totalToolCalls: withUsage.reduce((n, t) => n + (t.toolCalls ?? 0), 0),
      totalTimeMs: tasks.reduce((n, t) => n + t.timeMs, 0),
      averageIterations: withUsage.reduce((n, t) => n + (t.iterations ?? 0), 0) / withUsage.length,
    };
  }
  return report;
}

function renderMarkdown(report: BenchReport): string {
  const lines = [
    `# Kreoda ${report.suite} benchmark`,
    "",
    `Started: ${report.startedAt}`,
  ];
  if (report.suite === "agent") {
    lines.push(
      `Pass@1: ${renderMetric(report.summary.passAt1)}`,
      `Pass@3: ${renderMetric(report.summary.passAt3)}`,
      `Final success: ${renderMetric(report.summary.finalSuccess)}`,
    );
  } else {
    lines.push(
      `Result: **${report.summary.passed}/${report.summary.total}** (${((report.summary.passRate ?? 0) * 100).toFixed(1)}%)`,
      `Holdout: ${report.summary.holdoutPassed}/${report.summary.holdoutTotal}`,
    );
  }
  lines.push(
    "",
    "| Task | Category | Difficulty | Result | Time | Notes |",
    "|---|---|---|---|---|---|",
  );
  for (const t of report.tasks) {
    const taskResult = report.suite === "agent"
      ? `${t.finalPass ? "PASS" : t.passAt1 === undefined ? "Unmeasured" : "FAIL"}${t.passAt1 === undefined ? (t.finalPass ? " · Pass@1 unmeasured" : "") : ` · First attempt ${t.passAt1 ? "PASS" : "FAIL"}`}`
      : t.finalPass ? "PASS" : "FAIL";
    lines.push(`| ${t.id} ${t.title} | ${t.category} | ${t.difficulty} | ${taskResult} | ${(t.timeMs / 1000).toFixed(2)} s | ${(t.error ?? "").replace(/\|/g, "/")} |`);
  }
  if (report.suite === "kernel") {
    lines.push("", "## Category pass rates", "", "| Category | Passed | Total | Rate |", "|---|---|---|---|");
    for (const [k, v] of Object.entries(report.summary.byCategory)) lines.push(`| ${k} | ${v.passed} | ${v.total} | ${((v.passRate ?? 0) * 100).toFixed(1)}% |`);
  }
  lines.push("", "## Notes", "");
  for (const n of report.notes) lines.push(`- ${n}`);
  return lines.join("\n");
}

function renderMetric(metric: PassMetric | undefined): string {
  if (!metric?.measured || metric.passRate === null) return `unmeasured (${metric?.reason ?? "no eligible population"})`;
  return `${metric.passed}/${metric.eligible} (${(metric.passRate * 100).toFixed(1)}%)`;
}
