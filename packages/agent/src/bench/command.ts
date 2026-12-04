import { resolve } from "node:path";
import { BENCH_CATEGORIES, BENCH_TASKS } from "./tasks.js";
import { runAgentBench, runKernelBench } from "./run.js";
import { OpenAICompatibleProvider } from "../agent/provider.js";

interface CliArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

export async function runBenchCommand(positional: string[], args: CliArgs): Promise<number> {
  const kind = positional[0] ?? "kernel";
  const json = args.flags["json"] === true;
  if (kind === "list") {
    const listing = BENCH_TASKS.map((t) => ({ id: t.id, title: t.title, category: t.category, difficulty: t.difficulty, holdout: Boolean(t.holdout) }));
    if (json) process.stdout.write(`${JSON.stringify({ count: listing.length, categories: BENCH_CATEGORIES, tasks: listing }, null, 2)}\n`);
    else {
      process.stdout.write(`Kreoda benchmark tasks: ${listing.length} (${BENCH_CATEGORIES.length} categories)\n`);
      for (const t of listing) process.stdout.write(`  ${t.id}  ${t.category}/${t.difficulty}${t.holdout ? " [holdout]" : ""}  ${t.title}\n`);
    }
    return 0;
  }
  const category = typeof args.flags["category"] === "string" ? args.flags["category"] : undefined;
  const holdoutOnly = args.flags["holdout-only"] === true;
  let tasks = BENCH_TASKS;
  if (category) tasks = tasks.filter((t) => t.category === category);
  if (holdoutOnly) tasks = tasks.filter((t) => t.holdout);
  if (typeof args.flags["only"] === "string") tasks = tasks.filter((t) => t.id === args.flags["only"]);
  if (tasks.length === 0) {
    process.stderr.write("no benchmark tasks selected\n");
    return 3;
  }
  const outDir = typeof args.flags["out"] === "string" ? resolve(args.flags["out"]) : undefined;
  if (kind === "kernel") {
    const report = await runKernelBench({ tasks, ...(outDir ? { outDir } : {}) });
    if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write(`KERNEL BENCHMARK ${report.summary.passed}/${report.summary.total} passed (${(report.summary.passRate * 100).toFixed(1)}%) · holdout ${report.summary.holdoutPassed}/${report.summary.holdoutTotal}\n`);
    return report.summary.passed === report.summary.total ? 0 : 2;
  }
  if (kind === "agent") {
    const model = typeof args.flags["model"] === "string" ? args.flags["model"] : process.env["KREODA_LLM_MODEL"];
    let provider;
    if (model) {
      provider = new OpenAICompatibleProvider({
        model,
        ...(typeof args.flags["base-url"] === "string" ? { baseUrl: args.flags["base-url"] } : {}),
        ...(typeof args.flags["api-key"] === "string" ? { apiKey: args.flags["api-key"] } : {}),
        ...(typeof args.flags["timeout"] === "string" ? { timeoutMs: Number(args.flags["timeout"]) } : {}),
      });
    }
    const report = await runAgentBench({
      ...(provider ? { provider } : {}),
      tasks,
      attempts: Number(args.flags["attempts"] ?? 1),
      maxIterations: Number(args.flags["max-iterations"] ?? 8),
      ...(outDir ? { outDir } : {}),
    });
    if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      process.stdout.write(`AGENT BENCHMARK ${report.summary.passed}/${report.summary.total} passed (${(report.summary.passRate * 100).toFixed(1)}%)\n`);
      for (const n of report.notes) process.stdout.write(`  ${n}\n`);
    }
    return report.summary.passed === report.summary.total ? 0 : 2;
  }
  process.stderr.write(`unknown bench suite ${kind}; use kernel, agent or list\n`);
  return 3;
}
