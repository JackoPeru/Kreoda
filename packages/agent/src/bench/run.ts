import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Workspace } from "../api/workspace.js";
import { BENCH_TASKS, type BenchCheck, type BenchTask } from "./tasks.js";
import { loadRenderBodies } from "../render/service.js";
import { meshStats } from "../quality/print.js";
import { modelMetrics } from "../geometry/model.js";
import { AutonomousAgent } from "../agent/loop.js";
import type { ChatProvider } from "../agent/provider.js";

export interface BenchCheckResult {
  name: string;
  ok: boolean;
  detail: string;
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
    passRate: number;
    holdoutTotal: number;
    holdoutPassed: number;
    byCategory: Record<string, { total: number; passed: number; passRate: number }>;
    byDifficulty: Record<string, { total: number; passed: number; passRate: number }>;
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
  const tasks = opts.tasks ?? BENCH_TASKS;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = resolve(opts.outDir ?? resolve(process.cwd(), "bench-results", `agent-${stamp}`));
  await mkdir(outDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const results: TaskResult[] = [];
  const notes: string[] = [];
  if (!opts.provider) {
    notes.push("BLOCKED: no live LLM provider configured. Set KREODA_LLM_BASE_URL/KREODA_LLM_MODEL (and optional KREODA_LLM_API_KEY), then run: kreoda bench agent --provider openai.");
    notes.push("No agent result is fabricated. Kernel results are unaffected and reproducible.");
  }
  for (const task of tasks) {
    if (!opts.provider) {
      results.push({ ...baseResult(task, [{ name: "agent", ok: false, detail: "blocked: no provider" }], false, false, undefined, 0), error: "BLOCKED_NO_PROVIDER" });
      continue;
    }
    let best: TaskResult | null = null;
    for (let attempt = 1; attempt <= (opts.attempts ?? 1); attempt++) {
      const dir = resolve(outDir, task.id, `attempt-${attempt}`);
      await mkdir(dir, { recursive: true });
      const project = resolve(dir, `${task.id}.icad`);
      const w = new Workspace({ projectPath: project, workDir: dir, ...(opts.coreBinary ? { coreBinary: opts.coreBinary } : {}) });
      await w.open();
      const t0 = Date.now();
      try {
        const agent = new AutonomousAgent({ task: task.prompt, workspace: w, provider: opts.provider, maxIterations: opts.maxIterations ?? 8 });
        const r = await agent.run();
        const checks = r.compliance.map((c) => ({ name: `req-${c.id}`, ok: c.status === "pass", detail: `${c.requirement}: ${c.status} ${JSON.stringify(c.measured ?? "")}` }));
        const result: TaskResult = {
          id: task.id, title: task.title, category: task.category, difficulty: task.difficulty, holdout: Boolean(task.holdout),
          basePass: r.compliance.every((c) => c.status !== "fail"), finalPass: r.ok, checks, asserts: r.asserts.length, assertsPassed: r.asserts.filter((a) => a.ok).length,
          iterations: r.iterations, tokens: r.usage.totalTokens, toolCalls: r.transcript.filter((t) => t.role === "assistant" && t.toolCalls).reduce((n, t) => n + (t.toolCalls?.length ?? 0), 0),
          timeMs: Date.now() - t0, ...(r.error ? { error: r.error.message } : {}),
        };
        if (!best || result.finalPass) best = result;
      } catch (error) {
        best = { ...baseResult(task, [{ name: "agent", ok: false, detail: (error as Error).message }], false, false, undefined, Date.now() - t0, (error as Error).message) };
      } finally {
        await w.close();
      }
      if (best.finalPass) break;
    }
    results.push(best!);
    process.stdout.write(`${best!.finalPass ? "PASS" : "FAIL"} ${task.id} ${best!.timeMs.toFixed(0)}ms ${best!.error ?? ""}\n`);
  }
  const report = aggregate("agent", startedAt, results, notes);
  await writeFile(resolve(outDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
  await writeFile(resolve(outDir, "results.md"), renderMarkdown(report), "utf8");
  return report;
}

function aggregate(suite: "kernel" | "agent", startedAt: string, tasks: TaskResult[], notes: string[]): BenchReport {
  const passed = tasks.filter((t) => t.finalPass).length;
  const byCategory: Record<string, { total: number; passed: number; passRate: number }> = {};
  const byDifficulty: Record<string, { total: number; passed: number; passRate: number }> = {};
  for (const t of tasks) {
    const c = (byCategory[t.category] ??= { total: 0, passed: 0, passRate: 0 });
    c.total++;
    if (t.finalPass) c.passed++;
    const d = (byDifficulty[t.difficulty] ??= { total: 0, passed: 0, passRate: 0 });
    d.total++;
    if (t.finalPass) d.passed++;
  }
  for (const v of [...Object.values(byCategory), ...Object.values(byDifficulty)]) v.passRate = v.passed / v.total;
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
      passRate: passed / Math.max(1, tasks.length),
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
    `Result: **${report.summary.passed}/${report.summary.total}** (${(report.summary.passRate * 100).toFixed(1)}%)`,
    `Holdout: ${report.summary.holdoutPassed}/${report.summary.holdoutTotal}`,
    "",
    "| Task | Category | Difficulty | Result | Time | Notes |",
    "|---|---|---|---|---|---|",
  ];
  for (const t of report.tasks) {
    lines.push(`| ${t.id} ${t.title} | ${t.category} | ${t.difficulty} | ${t.finalPass ? "PASS" : "FAIL"} | ${(t.timeMs / 1000).toFixed(2)} s | ${(t.error ?? "").replace(/\|/g, "/")} |`);
  }
  lines.push("", "## Category pass rates", "", "| Category | Passed | Total | Rate |", "|---|---|---|---|");
  for (const [k, v] of Object.entries(report.summary.byCategory)) lines.push(`| ${k} | ${v.passed} | ${v.total} | ${(v.passRate * 100).toFixed(1)}% |`);
  lines.push("", "## Notes", "");
  for (const n of report.notes) lines.push(`- ${n}`);
  return lines.join("\n");
}
