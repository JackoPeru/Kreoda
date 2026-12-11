#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { Workspace } from "./api/workspace.js";
import { compileKml } from "./kml/compile.js";
import { specText, TOKENIZER_ID, toolSchemaProxyTokens } from "./spec/catalog.js";
import { PRINT_PROFILES } from "./quality/print.js";
import { McpServer } from "./mcp/server.js";
import { runAgentCommand } from "./agent/command.js";
import { runBenchCommand } from "./bench/command.js";
import type { RelayOptions } from "./core/relay.js";

const USAGE = `Kreoda headless AI CAD 0.2.0

Usage:
  kreoda spec [topic] [--json]
  kreoda compile <model.kml> [--json]
  kreoda eval <model.kml> [--project model.icad] [--incremental] [--rebuild]
                            [--out dir] [--no-save] [--no-strict] [--json]
  kreoda inspect <model.icad> [method] [--params JSON] [--json]
  kreoda validate <model.icad> [--min-wall 2] [--json]
  kreoda render <model.icad> --out preview.png [--views iso,front]
                            [--blueprint] [--mode shaded|wireframe|xray] [--json]
  kreoda print-check <model.icad> [--profile bambu-x1c] [--material pla]
                            [--visual map.png] [--json]
  kreoda export <model.icad> --format step|stl|3mf|obj|gltf|glb|icad --out file [--no-verify]
  kreoda mcp [--project model.icad | --relay ws://127.0.0.1:PORT] [--workdir dir]
  kreoda agent <task> [--project model.icad | --relay ws://127.0.0.1:PORT] [--max-iterations 8] [--json]
  kreoda bench [kernel|agent|list] [--json]

Exit codes: 0 ok, 2 validation/assert failure, 3 usage, 4 CAD execution, 5 IO, 6 agent provider failure.

Environment:
  KREODA_CORE           native core binary
  KREODA_LLM_BASE_URL   OpenAI-compatible base URL
  KREODA_LLM_MODEL      model id
  KREODA_LLM_API_KEY    optional bearer key
  KREODA_MCP_PROJECT    default project for MCP
  KREODA_RELAY_DEVICE_ID and KREODA_RELAY_CREDENTIAL are required with --relay.
`;

interface Args {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const body = a.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[body] = next;
        i++;
      } else {
        flags[body] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function str(args: Args, name: string): string | undefined {
  const v = args.flags[name];
  return typeof v === "string" ? v : undefined;
}
function bool(args: Args, name: string): boolean {
  return args.flags[name] === true;
}
function json(args: Args): boolean {
  return bool(args, "json");
}
function print(args: Args, value: unknown): void {
  if (json(args)) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  } else if (typeof value === "string") {
    process.stdout.write(`${value}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  }
}
function fail(message: string, code = 3): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

async function openWorkspace(project: string, workDir?: string): Promise<Workspace> {
  const w = new Workspace({ projectPath: resolve(project), workDir: resolve(workDir ?? process.cwd()) });
  await w.open();
  return w;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const command = args.positional[0];
  if (command === "version" || bool(args, "version")) {
    process.stdout.write(`kreoda 0.2.0 headless · tokenizer ${TOKENIZER_ID}\n`);
    return 0;
  }
  if (!command || command === "help" || bool(args, "help")) {
    process.stdout.write(USAGE);
    return command || bool(args, "help") ? 0 : 3;
  }
  if (command === "spec") {
    const topic = args.positional[1];
    if (json(args)) print(args, { text: specText(topic), tokenizer: TOKENIZER_ID, schemaProxyTokens: toolSchemaProxyTokens() });
    else process.stdout.write(`${specText(topic)}\n`);
    return 0;
  }
  if (command === "compile") {
    const file = args.positional[1] ?? fail("compile needs a KML file");
    const source = await readFile(file, "utf8").catch((e) => fail(`cannot read ${file}: ${e.message}`, 5));
    const result = compileKml(source);
    print(args, result);
    return result.ok ? 0 : 2;
  }
  if (command === "eval") {
    const file = args.positional[1] ?? fail("eval needs a KML file");
    const source = await readFile(file, "utf8").catch((e) => fail(`cannot read ${file}: ${e.message}`, 5));
    const abs = resolve(file);
    const project = str(args, "project") ?? `${abs.slice(0, -extname(abs).length)}.icad`;
    const existed = existsSync(project);
    let incremental = bool(args, "incremental");
    const outputDir = resolve(str(args, "out") ?? process.cwd());
    const w = new Workspace({ projectPath: resolve(project), workDir: outputDir });
    try {
      await w.open();
      if (bool(args, "rebuild") && existed) {
        const cp = await w.checkpoint("pre-rebuild");
        process.stderr.write(`checkpoint: ${cp.path}\n`);
        await w.close();
        await w.open(true);
        incremental = false;
      } else if (existed && !incremental) {
        if (!w.kmlState) {
          process.stderr.write(`project ${project} exists but has no KML state; pass --rebuild (checkpoint + fresh document) or a new --project\n`);
          return 3;
        }
        incremental = true;
        process.stderr.write(`note: existing project found; applying an incremental edit (${project})\n`);
      }
      const report = await w.evaluate(source, {
        incremental,
        strict: !bool(args, "no-strict"),
        save: !bool(args, "no-save"),
        scriptPath: abs,
        verifyExports: true,
      });
      if (!json(args)) printEvalHuman(report);
      else print(args, report);
      return exitFor(report);
    } finally {
      await w.close();
    }
  }
  if (command === "inspect") {
    const project = args.positional[1] ?? fail("inspect needs a project");
    const method = args.positional[2] ?? "summary";
    let params: Record<string, unknown> = {};
    if (str(args, "params")) {
      try {
        params = JSON.parse(str(args, "params")!) as Record<string, unknown>;
      } catch {
        fail("--params must be JSON", 3);
      }
    }
    const w = await openWorkspace(project);
    const result = await w.inspect(method, params);
    await w.close();
    print(args, result);
    return 0;
  }
  if (command === "validate") {
    const project = args.positional[1] ?? fail("validate needs a project");
    const w = await openWorkspace(project);
    const report = await w.validate({ includeThickness: true, ...(str(args, "min-wall") ? { minWallMm: Number(str(args, "min-wall")) } : {}) });
    await w.close();
    print(args, report);
    return report.ok ? 0 : 2;
  }
  if (command === "render") {
    const project = args.positional[1] ?? fail("render needs a project");
    const out = str(args, "out") ?? `${basename(project, extname(project))}.png`;
    const w = await openWorkspace(project);
    const views = str(args, "views")?.split(",") as never;
    const section = str(args, "section") ? parseSection(str(args, "section")!) : undefined;
    const artifacts = await w.render(out, {
      ...(views ? { views } : {}),
      blueprint: bool(args, "blueprint"),
      width: Number(str(args, "width") ?? 1200),
      height: Number(str(args, "height") ?? 900),
      mode: (str(args, "mode") as "shaded" | "wireframe" | "xray") ?? "shaded",
      ...(str(args, "explode") ? { explodeMm: Number(str(args, "explode")) } : {}),
      ...(section ? { section } : {}),
    });
    await w.close();
    print(args, artifacts);
    return 0;
  }
  if (command === "print-check") {
    const project = args.positional[1] ?? fail("print-check needs a project");
    const w = await openWorkspace(project);
    const report = await w.printCheck({
      profile: str(args, "profile") ?? "bambu-x1c",
      material: str(args, "material") ?? "pla",
      ...(str(args, "min-wall") ? { minWallMm: Number(str(args, "min-wall")) } : {}),
      ...(str(args, "overhang") ? { overhangDeg: Number(str(args, "overhang")) } : {}),
      ...(str(args, "visual") ? { visualPath: str(args, "visual")! } : {}),
    });
    await w.close();
    print(args, report);
    return report.summary.errors > 0 ? 2 : 0;
  }
  if (command === "export") {
    const project = args.positional[1] ?? fail("export needs a project");
    const format = str(args, "format") ?? fail("--format is required");
    const out = str(args, "out") ?? `${basename(project, extname(project))}.${format}`;
    const w = await openWorkspace(project);
    const result = await w.export(format, out, !bool(args, "no-verify"));
    await w.close();
    print(args, result);
    return result.ok ? 0 : 2;
  }
  if (command === "mcp") {
    const server = new McpServer({
      workDir: str(args, "workdir") ?? process.cwd(),
      ...(str(args, "project") ? { projectPath: str(args, "project")! } : {}),
      allowOutside: bool(args, "allow-outside"),
      relay: relayOptions(args),
    });
    await server.run();
    return 0;
  }
  if (command === "agent") {
    const task = args.positional.slice(1).join(" ");
    if (!task) fail("agent needs a task description", 3);
    return runAgentCommand(task, args, relayOptions(args));
  }
  if (command === "bench") {
    return runBenchCommand(args.positional.slice(1), args);
  }
  process.stderr.write(`unknown command ${command}\n\n${USAGE}`);
  return 3;
}

function relayOptions(args: Args): RelayOptions | undefined {
  if (args.flags["relay"] === undefined) return undefined;
  const url = str(args, "relay");
  if (!url || args.flags["project"] !== undefined) fail("--relay requires a URL and is mutually exclusive with --project", 3);
  const deviceId = process.env["KREODA_RELAY_DEVICE_ID"];
  const credential = process.env["KREODA_RELAY_CREDENTIAL"];
  if (!deviceId || !credential) fail("--relay requires KREODA_RELAY_DEVICE_ID and KREODA_RELAY_CREDENTIAL", 3);
  return { url, deviceId, credential };
}

function parseSection(spec: string): { axis: "x" | "y" | "z"; offsetMm: number } {
  const m = spec.match(/^([xyz])(?::(-?[\d.]+))?$/i);
  if (!m) fail("--section must be x|y|z[:offsetMm]", 3);
  return { axis: m[1]!.toLowerCase() as "x" | "y" | "z", offsetMm: Number(m[2] ?? 0) };
}

function printEvalHuman(report: Awaited<ReturnType<Workspace["evaluate"]>>): void {
  const features = Object.entries(report.symbols).map(([name, f]) => `${name}=${f.featureId}(${f.type})`).join(", ");
  process.stdout.write(`KML ${report.ok ? "OK" : "FAILED"} · revision ${report.revision ?? "?"} · ${features || "no symbols"}\n`);
  for (const a of report.asserts) process.stdout.write(`  ${a.ok ? "PASS" : "FAIL"} ${a.text}${a.value !== undefined ? ` -> ${JSON.stringify(a.value)}` : ""}\n`);
  for (const w of report.warnings) process.stdout.write(`  warning: ${w}\n`);
  for (const e of report.exports) process.stdout.write(`  ${e.verification?.ok === false ? "EXPORT FAILED" : "export"} ${e.path}${e.verification ? ` (${e.verification.checks.filter((c) => c.ok).length}/${e.verification.checks.length} checks)` : ""}\n`);
  for (const r of report.renders) process.stdout.write(`  render ${r.path} ${r.bytes}B\n`);
  if (report.error) process.stderr.write(`error ${report.error.code}: ${report.error.message}\n${JSON.stringify(report.error.detail ?? "", null, 2)}\n`);
}

function exitFor(report: Awaited<ReturnType<Workspace["evaluate"]>>): number {
  if (report.ok) return 0;
  if (report.error?.code.startsWith("KML_") || report.error?.code.startsWith("GEOM_") || report.error?.code.startsWith("PRINT_")) return 2;
  return 4;
}

main().then((code) => process.exit(code)).catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(4);
});
