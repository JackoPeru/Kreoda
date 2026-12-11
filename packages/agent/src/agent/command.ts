import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Workspace } from "../api/workspace.js";
import type { RelayOptions } from "../core/relay.js";
import { AutonomousAgent } from "./loop.js";
import { OpenAICompatibleProvider, type ChatProvider } from "./provider.js";

interface CliArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

export async function runAgentCommand(task: string, args: CliArgs, relay?: RelayOptions): Promise<number> {
  const project = resolve(String(args.flags["project"] ?? "agent-model.icad"));
  const workDir = resolve(String(args.flags["workdir"] ?? (project.split(/[\\/]/).slice(0, -1).join("/") || ".")));
  const json = args.flags["json"] === true;
  const maxIterations = Number(args.flags["max-iterations"] ?? 8);
  const maxTokens = Number(args.flags["max-tokens"] ?? 120000);
  const timeBudgetMs = Number(args.flags["time-budget"] ?? 20 * 60) * 1000;
  const model = typeof args.flags["model"] === "string" ? args.flags["model"] : undefined;
  const workspaceOptions = { projectPath: relay ? undefined : project, relay, workDir, allowOutside: args.flags["allow-outside"] === true };

  // Offline reference execution: useful for CI and for explaining a plan.
  // It is explicitly not an AI run and is never reported as one.
  if (args.flags["provider"] === "scripted" && typeof args.flags["script"] === "string") {
    const scriptPath = resolve(String(args.flags["script"]));
    if (!existsSync(scriptPath)) {
      process.stderr.write(`script not found: ${scriptPath}\n`);
      return 5;
    }
    const source = await readFile(scriptPath, "utf8");
    const w = new Workspace(workspaceOptions);
    await w.open();
    const report = await w.evaluate(source, { strict: true, save: true, verifyExports: false, scriptPath });
    const validation = await w.validate({ includeThickness: true });
    await w.close();
    const output = {
      mode: "deterministic-reference",
      notAnAiRun: true,
      note: "This replays a supplied KML script; it is not a live agent benchmark result.",
      ok: report.ok && validation.ok,
      evaluation: report,
      validation: { ok: validation.ok, findings: validation.findings },
    };
    if (json) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    else process.stdout.write(`deterministic reference ${output.ok ? "PASS" : "FAIL"} · revision ${report.revision ?? "?"}\n`);
    return output.ok ? 0 : 2;
  }

  let provider: ChatProvider;
  try {
    provider = new OpenAICompatibleProvider({
      model: model ?? process.env["KREODA_LLM_MODEL"] ?? "",
      ...(typeof args.flags["base-url"] === "string" ? { baseUrl: args.flags["base-url"] } : {}),
      ...(typeof args.flags["api-key"] === "string" ? { apiKey: args.flags["api-key"] } : {}),
      ...(typeof args.flags["temperature"] === "string" ? { temperature: Number(args.flags["temperature"]) } : {}),
      ...(typeof args.flags["timeout"] === "string" ? { timeoutMs: Number(args.flags["timeout"]) } : {}),
    });
    if (!provider.model) throw new Error("no model configured");
  } catch (error) {
    process.stderr.write(
      `agent blocked: ${(error as Error).message}\n` +
      "Configure an OpenAI-compatible endpoint:\n" +
      "  KREODA_LLM_BASE_URL=http://127.0.0.1:11434/v1\n" +
      "  KREODA_LLM_MODEL=qwen3:8b\n" +
      "  KREODA_LLM_API_KEY=... (optional)\n" +
      "No result is fabricated when the provider is unavailable.\n",
    );
    return 6;
  }

  const w = new Workspace(workspaceOptions);
  await w.open();
  const agent = new AutonomousAgent({
    task,
    workspace: w,
    provider,
    maxIterations,
    maxTokens,
    timeBudgetMs,
    printProfile: typeof args.flags["print-profile"] === "string" ? args.flags["print-profile"] : undefined,
    material: typeof args.flags["material"] === "string" ? args.flags["material"] : undefined,
    onEvent: json ? undefined : (event) => {
      if (event.type === "tool") process.stderr.write(`  [${event.iteration}] tool ${JSON.stringify((event.detail as { name: string }).name)}\n`);
    },
  });
  const result = await agent.run();
  await w.close();
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    process.stdout.write(`AGENT ${result.ok ? "PASS" : "FAIL"} · ${result.status} · ${result.iterations} iterations · ${result.usage.totalTokens} tokens\n`);
    for (const c of result.compliance) process.stdout.write(`  ${c.status.toUpperCase()} ${c.requirement}${c.measured !== undefined ? ` -> ${JSON.stringify(c.measured)}` : ""}\n`);
    if (result.error) process.stderr.write(`  error ${result.error.code}: ${result.error.message}\n`);
  }
  if (result.status === "provider_error") return 6;
  return result.ok ? 0 : 2;
}
