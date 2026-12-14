#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EDIT_SEEDS } from "./bench-edit-seeds.mjs";
import { acquireRunLock, candidateAudit, configFingerprint, makeCandidateSlots, markInterrupted, nextExecutionTry, readJson, requestProviderJson, slotDisposition, terminalResults, validateCheckpoint, writeJsonAtomic } from "./bench-resume.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const WORKSPACE_ROOT = ROOT;
const OUTPUT_ROOT = resolve(WORKSPACE_ROOT, ".codex", "tmp");
const PINNED_FORMA = "5cecae80d791c63d0e9524996b51a3183d6f472c";
const PROCESS_MEMORY_INTERVAL_MS = 50;
const PROCESS_MEMORY_INCLUSION = "Sum psutil Process.memory_info().rss for MCP PID and recursively observed descendants at each complete sample; sampler excluded.";
const PROCESS_MEMORY_WINDOW = "Task model/eval MCP tool-call intervals, including seed modeling; unit setup, provider waits, export, and verification excluded.";
const PROCESS_MEMORY_SAMPLING_NOTE = "50 ms target polling plus immediate window-boundary samples; shorter peaks between samples can be missed.";
const MODELING_PROMPT = "You are a CAD modeler. Use the available tools to create the requested geometry as part body in millimetres. Use one modeling call where possible and keep the result editable as supported by this CAD system. Verify that the result satisfies the request. When done, reply FINAL.";
const SYSTEM_PROMPT = `${MODELING_PROMPT} Do not write files. The harness will export the result separately.`;
const EXPORT_PROMPT = `${MODELING_PROMPT} Use the export tool without a path when ready to export the requested format.`;
const DEFAULTS = { attempts: 1, iterations: 3, maxTokens: 1024, timeoutMs: 180_000 };

function usage() {
  return `Paired Kreoda + Forma CAD benchmark\n\nUsage:\n  node scripts/bench-compare-cad.mjs --help\n  node scripts/bench-compare-cad.mjs --list\n  node scripts/bench-compare-cad.mjs [--only ID[,ID...]] [--attempts N] [--iterations N] [--max-tokens N]\n    --forma-mcp PATH --sdk-node-modules PATH --freecad-python PATH (--out DIR | --resume RUN_DIR) [--kreoda-cli PATH]\n    [--kreoda-core PATH] [--forma-source PATH] [--timeout-ms N]\n    [--slicer-exe PATH --slicer-machine PATH --slicer-process PATH --slicer-filament PATH]\n\n--out and --resume paths must stay inside the checkout .codex/tmp directory. Resume requires the original knobs and runtime paths.\nOptional slicer config enables isolated F41/F42 STL slicing; without it print metrics stay unmeasured.\nProvider: KREODA_LLM_BASE_URL, KREODA_LLM_MODEL, optional KREODA_LLM_API_KEY.\nTemperature fixed at 0. No provider values or credentials are written to logs.\n`;
}

function parseArgs(argv) {
  const values = {};
  const only = [];
  const boolean = new Set(["help", "list"]);
  const accepted = new Set(["help", "list", "only", "attempts", "iterations", "max-tokens", "timeout-ms", "forma-mcp", "sdk-node-modules", "freecad-python", "kreoda-cli", "kreoda-core", "forma-source", "out", "resume", "slicer-exe", "slicer-machine", "slicer-process", "slicer-filament"]);
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("--")) throw new Error(`unexpected argument: ${raw}`);
    const [name, inline] = raw.slice(2).split(/=(.*)/s, 2);
    if (!accepted.has(name)) throw new Error(`unknown option: --${name}`);
    if (boolean.has(name)) {
      if (inline !== undefined) throw new Error(`--${name} takes no value`);
      values[name] = true;
      continue;
    }
    const value = inline ?? argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`--${name} requires a value`);
    if (name === "only") {
      const ids = value.split(",").map((x) => x.trim()).filter(Boolean);
      if (!ids.length) throw new Error("--only requires at least one task id");
      only.push(...ids);
    } else {
      if (values[name] !== undefined) throw new Error(`--${name} may be supplied once`);
      values[name] = value;
    }
  }
  values.only = only;
  for (const [name, fallback] of Object.entries({ attempts: DEFAULTS.attempts, iterations: DEFAULTS.iterations, "max-tokens": DEFAULTS.maxTokens, "timeout-ms": DEFAULTS.timeoutMs })) {
    const raw = values[name];
    const parsed = raw === undefined ? fallback : Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`--${name} must be a positive integer`);
    values[name] = parsed;
  }
  if (new Set(values.only).size !== values.only.length) throw new Error("--only contains duplicate task ids");
  if (values.out && values.resume) throw new Error("--out and --resume cannot be combined");
  const slicerOptions = ["slicer-exe", "slicer-machine", "slicer-process", "slicer-filament"];
  if (slicerOptions.some((name) => values[name]) && !slicerOptions.every((name) => values[name])) {
    throw new Error("slicer config requires --slicer-exe, --slicer-machine, --slicer-process, and --slicer-filament");
  }
  return values;
}

export function selectTasks(tasks, only) {
  const taskIds = new Set(tasks.map((task) => task.id));
  const unknown = only.find((id) => !taskIds.has(id));
  if (unknown) throw Object.assign(new Error(`unknown task id: ${unknown}`), { code: "ARGUMENTS" });
  const selectedIds = new Set(only);
  return only.length ? tasks.filter((task) => selectedIds.has(task.id)) : tasks;
}

function log(event, fields = {}, level = "info") {
  process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...sanitize(fields) })}\n`);
}

function sanitizeText(value) {
  return String(value)
    .replace(/file:\/\/\/[^\s"'<>]+/gi, "<PATH>")
    .replace(/[A-Za-z]:[\\/](?:[^\s"'<>|]+[\\/])*[^\s"'<>|]*/g, "<PATH>")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "<URL>")
    .replace(/\/(?:home|Users|tmp|private|opt|workspace|mnt)\/[^\s"'<>]+/g, "<PATH>");
}

function sanitize(value) {
  if (typeof value === "string") return sanitizeText(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item)]));
  return value;
}

function jsonLogError(error) {
  const message = sanitizeText(error?.message ?? error ?? "unknown error");
  return { code: error?.code ?? "ERROR", message, ...(error?.retryAfter ? { retryAfter: error.retryAfter } : {}) };
}

async function fileIdentity(path) {
  const data = await readFile(path);
  const info = await stat(path);
  return { name: basename(path), sizeBytes: info.size, sha256: createHash("sha256").update(data).digest("hex") };
}

function kreodaCheckoutProvenance() {
  try {
    const commit = execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim();
    const dirty = Boolean(execFileSync("git", ["-C", ROOT, "status", "--porcelain", "--untracked-files=normal"], { encoding: "utf8", windowsHide: true }).trim());
    return { commit, dirty };
  } catch {
    throw Object.assign(new Error("Kreoda checkout provenance could not be read"), { code: "KREODA_PROVENANCE" });
  }
}

function positiveInt(value, fallback, label) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw Object.assign(new Error(`${label} must be a positive integer`), { code: "ARGUMENTS" });
  return n;
}

function isWithin(root, path) {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function findCorePath(cliPath, optionPath) {
  const given = optionPath || process.env.KREODA_CORE;
  if (given) {
    const p = resolve(given);
    if (!existsSync(p)) throw Object.assign(new Error("Kreoda core binary is unavailable"), { code: "KREODA_CORE" });
    return p;
  }
  const modulePath = resolve(dirname(cliPath), "..", "dist", "core", "locate.js");
  if (!existsSync(modulePath)) throw Object.assign(new Error("compiled Kreoda core locator is unavailable; pass --kreoda-core"), { code: "KREODA_CORE" });
  try {
    const { findCoreBinary } = await import(pathToFileURL(modulePath).href);
    return findCoreBinary(ROOT);
  } catch {
    throw Object.assign(new Error("Kreoda core binary could not be located; pass --kreoda-core"), { code: "KREODA_CORE" });
  }
}

function providerConfig() {
  const model = process.env.KREODA_LLM_MODEL;
  const baseUrl = process.env.KREODA_LLM_BASE_URL;
  if (!model || !baseUrl) throw Object.assign(new Error("set KREODA_LLM_MODEL and KREODA_LLM_BASE_URL before running"), { code: "PROVIDER_CONFIG" });
  let url;
  try { url = new URL(baseUrl); } catch { throw Object.assign(new Error("KREODA_LLM_BASE_URL must be a valid URL"), { code: "PROVIDER_CONFIG" }); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw Object.assign(new Error("KREODA_LLM_BASE_URL must be HTTP(S) without embedded credentials"), { code: "PROVIDER_CONFIG" });
  return { model, baseUrl: baseUrl.replace(/\/$/, ""), apiKey: process.env.KREODA_LLM_API_KEY || undefined };
}

function safeChildEnv(corePath) {
  const env = {};
  for (const key of ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP", "ComSpec"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.KREODA_CORE = corePath;
  return env;
}

function removeOutputFields(tool) {
  const schema = structuredClone(tool.inputSchema ?? { type: "object", properties: {} });
  for (const key of ["path", "paths", "out", "project"]) delete schema.properties?.[key];
  if (Array.isArray(schema.required)) schema.required = schema.required.filter((key) => !["path", "paths", "out", "project"].includes(key));
  return { name: tool.name, description: tool.description ?? "", inputSchema: schema };
}

function toOpenAiTools(mcpTools) {
  return mcpTools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } }));
}

function usageFrom(raw) {
  const input = raw?.prompt_tokens ?? raw?.input_tokens ?? null;
  const output = raw?.completion_tokens ?? raw?.output_tokens ?? null;
  const reasoning = raw?.completion_tokens_details?.reasoning_tokens ?? raw?.reasoning_tokens ?? null;
  const total = raw?.total_tokens ?? (input !== null && output !== null ? input + output : null);
  return { inputTokens: Number.isFinite(input) ? input : null, outputTokens: Number.isFinite(output) ? output : null, reasoningTokens: Number.isFinite(reasoning) ? reasoning : null, totalTokens: Number.isFinite(total) ? total : null };
}

async function chat(provider, messages, tools, maxTokens, timeoutMs) {
  try {
    const body = await requestProviderJson(provider,
      { model: provider.model, messages, tools, tool_choice: "auto", temperature: 0, max_tokens: maxTokens }, timeoutMs);
    const message = body.choices?.[0]?.message;
    if (!message) throw Object.assign(new Error("provider response omitted assistant message"), { code: "PROVIDER_RESPONSE" });
    return {
      content: typeof message.content === "string" ? message.content : "",
      toolCalls: (message.tool_calls ?? []).map((call, index) => ({ id: call.id || `call_${index + 1}`, name: call.function?.name ?? "", arguments: call.function?.arguments ?? "{}" })),
      finishReason: body.choices?.[0]?.finish_reason ?? null,
      usage: usageFrom(body.usage),
    };
  } catch (error) {
    if (error?.code) throw error;
    throw Object.assign(new Error("provider request failed"), { code: "PROVIDER_REQUEST" });
  }
}

function parseToolArguments(raw) {
  if (raw && typeof raw === "object") return raw;
  try { return JSON.parse(raw || "{}"); } catch { return null; }
}

function formatExtension(format) {
  const normalized = String(format ?? "step").toLowerCase().replace(/^\./, "");
  return new Set(["step", "stp", "stl", "3mf", "obj", "gltf", "glb", "svg", "png", "blend", "icad"]).has(normalized) ? normalized : "step";
}

function mcpContent(result) {
  const content = (result?.content ?? []).map((item) => {
    if (item.type === "text") return sanitizeText(item.text);
    if (item.type === "image") return `[image omitted; ${item.data?.length ?? 0} base64 chars]`;
    if (item.type === "audio") return `[audio omitted; ${item.data?.length ?? 0} base64 chars]`;
    if (item.type === "resource") return `[resource omitted: ${item.resource?.uri ?? "unknown"}]`;
    return `[${item.type ?? "content"} omitted]`;
  });
  const value = { isError: result?.isError === true || result?.structuredContent?.ok === false, content, ...(result?.structuredContent ? { structuredContent: sanitize(result.structuredContent) } : {}) };
  return { value, text: JSON.stringify(value) };
}

function toolExportArgs(engine, task, directory, input) {
  const args = { ...(input && typeof input === "object" ? input : {}) };
  delete args.path;
  delete args.paths;
  delete args.out;
  const ext = formatExtension(engine === "forma"
    ? task.export?.format ?? args.format ?? "step"
    : args.format ?? task.export?.format ?? "step");
  args.path = join(directory, `model-export.${ext}`);
  if (engine === "kreoda") {
    args.format = ext;
    args.verify = true;
  } else {
    args.scene = true;
  }
  return args;
}

async function safeToolCall(client, name, args, timeoutMs, memorySampler = null) {
  const measure = memorySampler && (name === "model" || name === "eval");
  if (measure) await memorySampler.startWindow();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await client.callTool({ name, arguments: args }, undefined, { signal: controller.signal, timeout: timeoutMs + 1000, maxTotalTimeout: timeoutMs + 1000 });
  } catch (error) {
    if (controller.signal.aborted) {
      await client.close().catch(() => {});
      throw Object.assign(new Error(`MCP tool call timed out after ${timeoutMs} ms`), { code: "MCP_TIMEOUT" });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (measure) await memorySampler.stopWindow();
  }
}

function timed(promise, timeoutMs, message, onTimeout) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        Promise.resolve(onTimeout?.()).catch(() => {});
        reject(Object.assign(new Error(message), { code: "MCP_TIMEOUT" }));
      }, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function isFinal(text) {
  return String(text ?? "").trimEnd().split(/\r?\n/).at(-1)?.trim().toUpperCase() === "FINAL";
}

function assertionLines(source) {
  return String(source ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => /^assert\b/i.test(line)).map((line) => line.replace(/^assert\s+/i, ""));
}

function taskAssertions(task) {
  return { source: assertionLines(task.source), edit: assertionLines(task.edit?.source), sourceAppliesToResult: !task.edit };
}

function sumUsage(turns) {
  const sum = (field) => {
    const values = turns.map((turn) => turn.usage[field]).filter(Number.isFinite);
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  };
  return { inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), reasoningTokens: sum("reasoningTokens"), totalTokens: sum("totalTokens") };
}

async function runAgent({ engine, task, settings, provider, client, serverTools, sessionDir, common, memorySampler }) {
  const llmTools = toOpenAiTools(serverTools);
  const byName = new Map(serverTools.map((tool) => [tool.name, tool]));
  const turns = [];
  const messages = [{ role: "system", content: common.systemPrompt }, { role: "user", content: task.prompt }];
  let toolCalls = 0;
  let finalEmitted = false;
  let status = "running";
  let error = null;
  let nativeArtifact = null;
  let toolTimedOut = false;
  const start = Date.now();
  for (let turn = 1; turn <= settings.iterations; turn++) {
    try {
      const requestStart = performance.now();
      const response = await chat(provider, messages, llmTools, settings.maxTokens, settings.timeoutMs);
      const record = { turn, providerMs: performance.now() - requestStart, content: sanitizeText(response.content), finishReason: response.finishReason, usage: response.usage, calls: [] };
      turns.push(record);
      finalEmitted = response.toolCalls.length === 0 && isFinal(response.content);
      const assistant = { role: "assistant", content: response.content || null };
      if (response.toolCalls.length) assistant.tool_calls = response.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }));
      messages.push(assistant);
      if (finalEmitted && response.toolCalls.length === 0) { status = "final"; break; }
      if (response.toolCalls.length === 0) { status = "no_final"; break; }
      for (let index = 0; index < response.toolCalls.length; index++) {
        const call = response.toolCalls[index];
        toolCalls++;
        const args = parseToolArguments(call.arguments);
        let safeResult;
        let mcpMs = null;
        if (!args || !byName.has(call.name)) {
          safeResult = { isError: true, content: [!args ? "invalid JSON tool arguments" : `unknown tool: ${call.name}`] };
        } else {
          const exportDir = call.name === "export" ? await mkdtemp(join(sessionDir, "tool-export-")) : null;
          const actualArgs = exportDir ? toolExportArgs(engine, task, exportDir, args) : args;
          for (const key of ["path", "paths", "out"]) if (call.name !== "export") delete actualArgs[key];
          delete actualArgs.project;
          const samplerControlStartMs = memorySampler?.controlTimeMs() ?? 0;
          const callStart = performance.now();
          try {
            safeResult = mcpContent(await safeToolCall(client, call.name, actualArgs, settings.timeoutMs, memorySampler)).value;
            if (task.export && exportDir && !safeResult.isError && actualArgs.path.endsWith(`.${task.export.format}`) && existsSync(actualArgs.path)) {
              const file = await realpath(actualArgs.path);
              if (!isWithin(await realpath(exportDir), file) || !isWithin(await realpath(sessionDir), file)) {
                throw new Error("Requested export artifact escaped its directory");
              }
              nativeArtifact = { file, turn, toolCall: toolCalls };
            }
          } catch (toolError) {
            safeResult = { isError: true, content: [jsonLogError(toolError).message] };
            if (toolError?.code === "MCP_TIMEOUT") {
              error = jsonLogError(toolError);
              status = "mcp_timeout";
              toolTimedOut = true;
            }
          } finally {
            const samplerControlMs = (memorySampler?.controlTimeMs() ?? samplerControlStartMs) - samplerControlStartMs;
            mcpMs = Math.max(0, performance.now() - callStart - samplerControlMs);
          }
        }
        record.calls.push({ id: call.id, name: call.name, arguments: sanitize(args ?? call.arguments), mcpMs, isError: safeResult.isError, result: safeResult });
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(safeResult) });
        if (toolTimedOut) break;
      }
      if (toolTimedOut) break;
      if (turn === settings.iterations) status = "iteration_limit";
    } catch (turnError) {
      error = jsonLogError(turnError);
      status = turnError?.code === "PROVIDER_RATE_LIMIT" ? "provider_rate_limit"
        : turnError?.code === "TIMEOUT" ? "timeout" : "provider_error";
      break;
    }
  }
  return { status, error, finalEmitted, toolCalls, elapsedMs: Date.now() - start, usage: sumUsage(turns), turns, toolSchema: serverTools, llmToolSchema: llmTools, nativeArtifact };
}

function captureStderr(stream) {
  let bytes = 0;
  stream?.on("data", (chunk) => { bytes += chunk.length; });
  return () => bytes;
}

function unmeasuredProcessMemory(reason, targetPid = null) {
  return {
    schema: "paired-cad-process-memory/v1", status: "unmeasured", metric: "peakWorkingSetBytes",
    peakWorkingSetBytes: null, reason, targetPid, sampler: "psutil", intervalMs: PROCESS_MEMORY_INTERVAL_MS,
    samplingNote: PROCESS_MEMORY_SAMPLING_NOTE,
    samplerControlTimeMs: 0,
    windowCount: 0, sampleCount: 0, attemptedSampleCount: 0, missingSampleCount: 0,
    incompleteSampleCount: 0, omittedProcessCount: 0, vanishedProcessCount: 0,
    inaccessibleProcessCount: 0, maxProcessCount: 0, inclusionBasis: PROCESS_MEMORY_INCLUSION,
    windowBasis: PROCESS_MEMORY_WINDOW, windows: [],
  };
}

async function startProcessMemorySampler(settings, targetPid) {
  if (!Number.isSafeInteger(targetPid) || targetPid <= 0) {
    const details = unmeasuredProcessMemory("MCP process PID unavailable from stdio transport");
    return { details, controlTimeMs: () => 0, startWindow: async () => {}, stopWindow: async () => {}, finish: async () => details };
  }
  const command = process.env.KREODA_BENCH_PYTHON || (process.platform === "win32" ? "py" : "python3");
  const pythonLauncher = process.platform === "win32" && basename(command).toLowerCase().replace(/\.exe$/, "") === "py";
  const args = [
    ...(pythonLauncher ? ["-3"] : []), settings.processMemorySampler, "--pid", String(targetPid),
    "--interval-ms", String(PROCESS_MEMORY_INTERVAL_MS),
  ];
  let child;
  try {
    child = spawn(command, args, { cwd: settings.runRoot, env: settings.samplerEnv, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    const details = unmeasuredProcessMemory(`process sampler could not start (${error?.code ?? "SPAWN"})`, targetPid);
    return { details, controlTimeMs: () => 0, startWindow: async () => {}, stopWindow: async () => {}, finish: async () => details };
  }
  const lines = createInterface({ input: child.stdout });
  const queued = [];
  const waiting = [];
  let closed = false;
  let closeError = null;
  lines.on("line", (line) => {
    let value;
    try { value = JSON.parse(line); } catch { value = { type: "error", reason: "sampler returned invalid JSON" }; }
    const waiter = waiting.shift();
    if (waiter) { clearTimeout(waiter.timer); waiter.resolve(value); }
    else queued.push(value);
  });
  const rejectWaiting = (error) => {
    closed = true;
    closeError = error;
    for (const waiter of waiting.splice(0)) { clearTimeout(waiter.timer); waiter.reject(error); }
  };
  child.once("error", (error) => rejectWaiting(error));
  child.once("close", (code) => rejectWaiting(new Error(`sampler exited${code === null ? "" : ` (${code})`}`)));
  child.stdin.on("error", rejectWaiting);
  child.stdout.on("error", rejectWaiting);
  function receive(timeoutMs = 5000) {
    if (queued.length) return Promise.resolve(queued.shift());
    if (closed) return Promise.reject(closeError ?? new Error("sampler exited"));
    return new Promise((resolveReceive, rejectReceive) => {
      const waiter = { resolve: resolveReceive, reject: rejectReceive };
      waiter.timer = setTimeout(() => {
        const index = waiting.indexOf(waiter);
        if (index >= 0) waiting.splice(index, 1);
        rejectReceive(new Error("sampler response timed out"));
      }, timeoutMs);
      waiting.push(waiter);
    });
  }
  async function send(op) {
    if (closed) throw closeError ?? new Error("sampler exited");
    const response = receive();
    child.stdin.write(`${JSON.stringify({ op })}\n`);
    return response;
  }
  let ready;
  try { ready = await receive(); }
  catch (error) {
    child.stdin.end();
    const details = unmeasuredProcessMemory(`process sampler unavailable (${error?.message ?? "startup failed"})`, targetPid);
    return { details, controlTimeMs: () => 0, startWindow: async () => {}, stopWindow: async () => {}, finish: async () => details };
  }
  const details = {
    schema: "paired-cad-process-memory/v1", status: ready.status === "ready" ? "sampling" : "unmeasured",
    metric: "peakWorkingSetBytes", peakWorkingSetBytes: null, reason: ready.reason ?? null,
    targetPid, sampler: ready.sampler ?? "psutil", samplerVersion: ready.samplerVersion ?? null,
    pythonVersion: ready.pythonVersion ?? null, intervalMs: PROCESS_MEMORY_INTERVAL_MS,
    samplingNote: ready.samplingNote ?? PROCESS_MEMORY_SAMPLING_NOTE,
    windowCount: 0, sampleCount: 0, attemptedSampleCount: 0, missingSampleCount: 0,
    incompleteSampleCount: 0, maxProcessCount: 0,
    inclusionBasis: ready.inclusionBasis ?? PROCESS_MEMORY_INCLUSION,
    windowBasis: ready.windowBasis ?? PROCESS_MEMORY_WINDOW, windows: [],
  };
  if (ready.status !== "ready") {
    child.stdin.end();
    return { details, controlTimeMs: () => 0, startWindow: async () => {}, stopWindow: async () => {}, finish: async () => details };
  }
  let failure = null;
  let activeControlMs = 0;
  let totalControlMs = 0;
  const windowControlMs = [];
  const control = async (op) => {
    try {
      const response = await send(op);
      if (response.type === "error") failure = response.reason ?? "sampler command failed";
      return response;
    } catch (error) {
      failure = `sampler control failed (${error?.message ?? "unknown error"})`;
      return null;
    }
  };
  return {
    details,
    controlTimeMs: () => totalControlMs,
    startWindow: async () => {
      activeControlMs = 0;
      const start = performance.now();
      await control("start");
      const elapsed = performance.now() - start;
      activeControlMs += elapsed;
      totalControlMs += elapsed;
    },
    stopWindow: async () => {
      const start = performance.now();
      await control("stop");
      const elapsed = performance.now() - start;
      activeControlMs += elapsed;
      totalControlMs += elapsed;
      windowControlMs.push(activeControlMs);
    },
    finish: async () => {
      const summary = await control("finish");
      child.stdin.end();
      if (summary?.type === "summary") {
        const { type, ...result } = summary;
        const windows = result.windows.map((window, index) => {
          const controlTimeMs = windowControlMs[index] ?? 0;
          return {
            ...window, samplerControlTimeMs: Math.round(controlTimeMs * 1000) / 1000,
          };
        });
        return { ...result, samplerControlTimeMs: Math.round(totalControlMs * 1000) / 1000, windows, reason: result.reason ?? failure };
      }
      const fallback = unmeasuredProcessMemory(failure ?? "process sampler did not return a summary", targetPid);
      return { ...fallback, samplerVersion: details.samplerVersion, pythonVersion: details.pythonVersion };
    },
  };
}

async function connectMcp(engine, settings) {
  const Client = (await import(pathToFileURL(join(settings.sdkPackage, "dist", "esm", "client", "index.js")).href)).Client;
  const StdioClientTransport = (await import(pathToFileURL(join(settings.sdkPackage, "dist", "esm", "client", "stdio.js")).href)).StdioClientTransport;
  const command = engine === "kreoda" ? process.execPath : settings.formaMcp;
  const args = engine === "kreoda" ? [settings.kreodaCli, "mcp", "--project", join(settings.sessionDir, "session.icad"), "--workdir", settings.sessionDir] : [];
  const transport = new StdioClientTransport({ command, args, cwd: settings.sessionDir, env: settings.childEnv, stderr: "pipe" });
  const stderrBytes = captureStderr(transport.stderr);
  const client = new Client({ name: "kreoda-forma-paired-bench", version: "1.0.0" });
  try { await timed(client.connect(transport), 30_000, "MCP server start timed out", () => client.close()); }
  catch (error) { await client.close().catch(() => {}); throw error; }
  const mcpProcess = transport._process;
  return { client, transport, stderrBytes, mcpPid: Number.isSafeInteger(mcpProcess?.pid) ? mcpProcess.pid : null };
}

async function listServerTools(client, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await client.listTools(undefined, { signal: controller.signal, timeout: timeoutMs + 1000, maxTotalTimeout: timeoutMs + 1000 });
  } catch (error) {
    if (controller.signal.aborted) {
      await client.close().catch(() => {});
      throw Object.assign(new Error(`MCP listTools timed out after ${timeoutMs} ms`), { code: "MCP_TIMEOUT" });
    }
    throw error;
  } finally { clearTimeout(timer); }
}

async function runVerifier(settings, artifact, taskId, options) {
  const file = await fileIdentity(artifact);
  const args = [settings.stepVerifier, artifact, "--task-id", taskId, ...options];
  const run = await new Promise((resolveRun) => {
    const cwd = dirname(artifact);
    const env = { ...settings.childEnv, PYTHONDONTWRITEBYTECODE: "1", APPDATA: cwd, LOCALAPPDATA: cwd };
    const child = spawn(settings.freecadPython, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 120_000);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => { clearTimeout(timer); resolveRun({ exitCode: 127, stdout, stderr: error.message, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); resolveRun({ exitCode: code ?? 1, stdout, stderr, timedOut }); });
  });
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean);
  let verification;
  try { verification = JSON.parse(lines.at(-1)); }
  catch { verification = { status: "error", reason: "FreeCAD verifier returned no JSON", stderr: sanitizeText(run.stderr).slice(-2000) }; }
  if (run.timedOut) return { status: "error", reason: "FreeCAD verifier timed out after 120000 ms", artifact: file, verifierExitCode: run.exitCode };
  if (run.exitCode !== 0) return { status: "error", reason: `FreeCAD verifier exited with code ${run.exitCode}`, artifact: file, verifierExitCode: run.exitCode };
  return { ...verification, artifact: file, verifierExitCode: run.exitCode };
}

function checkRequirements(task, verification, editCheck, nativeExport, printAnalysis, agent, engine, harnessExport) {
  const req = [...(verification?.checks ?? []), ...(verification?.assertions ?? [])];
  if (editCheck) req.push(editCheck);
  if (nativeExport) req.push({ name: `nativeExport:${task.export.format}`, kind: "exportRoundTrip",
    status: nativeExport.status === "error" ? "unverified" : nativeExport.status, reason: nativeExport.reason });
  if (task.print) {
    req.push({ name: "printability", status: printAnalysis?.status === "measured" ? "pass" : printAnalysis?.status === "failed" ? "fail" : "unverified",
      reason: printAnalysis?.status === "measured" ? "Bambu generated G-code for the configured profile; physical printing was not evaluated." : printAnalysis?.reason ?? "Optional slicer config was not supplied." });
  }
  if (task.id === "F42-overhang") {
    req.push({ name: "supportNeedClaim", status: printAnalysis?.supportComparison?.status === "pass" || printAnalysis?.supportComparison?.status === "fail"
      ? printAnalysis.supportComparison.status : "unverified",
    reason: printAnalysis?.supportComparison?.reason ?? "Support claim was not measured." });
  }
  if (["unverified", "error"].includes(verification?.status) && !req.some((item) => item.name === "geometry")) {
    req.unshift({ name: "geometry", status: "unverified", reason: verification?.reason ?? "No independently verified STEP geometry." });
  }
  return requirementsWithEmptySceneFailure(req, agent, verification, engine, harnessExport);
}

const GEOMETRY_CHECK_KINDS = new Set(["geometry", "bbox", "volume", "volumeRel", "valid", "bodies", "clearance", "noInterference", "thickness", "holeCount", "holeDiameter", "toothCount"]);
const UNMEASURED_AGENT_STATUSES = new Set(["mcp_error", "mcp_timeout", "provider_error", "provider_rate_limit", "timeout"]);
const EMPTY_SCENE_MESSAGE = "EXPORT_FAILED: nothing to export: the document has no solids";

function hasExplicitEmptySceneExport(engine, harnessExport) {
  if (harnessExport?.status !== "error" || harnessExport.result?.isError !== true) return false;
  const content = harnessExport.result.content?.[0];
  if (typeof content !== "string") return false;
  if (engine === "kreoda") {
    try {
      const error = JSON.parse(content)?.error;
      return error?.code === "EXPORT_FAILED" && error.message === EMPTY_SCENE_MESSAGE;
    } catch { return false; }
  }
  return engine === "forma" && content.trim() === "ERR: scene has no parts to export";
}

function isMeasuredEmptySceneFailure(agent, verification, engine, harnessExport) {
  return !UNMEASURED_AGENT_STATUSES.has(agent?.status)
    && !verification?.metrics
    && hasExplicitEmptySceneExport(engine, harnessExport);
}

function requirementsWithEmptySceneFailure(requirements, agent, verification, engine, harnessExport) {
  if (!isMeasuredEmptySceneFailure(agent, verification, engine, harnessExport)) return requirements;
  const result = [...requirements];
  const geometryIndex = result.findIndex((check) => check.name === "geometry");
  const failedGeometry = { name: "geometry", kind: "geometry", status: "fail", reason: "Harness export explicitly confirmed that the document has no solids." };
  if (geometryIndex < 0) result.unshift(failedGeometry);
  else result[geometryIndex] = { ...result[geometryIndex], status: "fail", reason: failedGeometry.reason };
  return result;
}

function scoreChecks(checks) {
  if (checks.some((check) => check.status === "fail")) return "fail";
  return checks.length && checks.every((check) => check.status === "pass") ? "pass" : "unmeasured";
}

function candidateScores(agent, verification, requirements, engine, harnessExport) {
  if (UNMEASURED_AGENT_STATUSES.has(agent?.status)) {
    return { geometry: "unmeasured", agentCompletion: "unmeasured", fullRequirements: "unmeasured" };
  }
  const measuredGeometryChecks = (verification?.checks ?? []).filter((check) => GEOMETRY_CHECK_KINDS.has(check.kind));
  const emptySceneFailure = isMeasuredEmptySceneFailure(agent, verification, engine, harnessExport);
  const effectiveRequirements = requirementsWithEmptySceneFailure(requirements, agent, verification, engine, harnessExport);
  return {
    geometry: verification?.metrics ? scoreChecks(measuredGeometryChecks) : emptySceneFailure ? "fail" : "unmeasured",
    agentCompletion: agent.status === "final" && agent.finalEmitted ? "pass" : "fail",
    fullRequirements: scoreChecks(effectiveRequirements),
  };
}

/**
 * Rescore a stored paired-cad-report/v1 without changing its source records.
 * Offline invocation, writing a separate report from repo root:
 * node --input-type=module -e 'import { readFile, writeFile } from "node:fs/promises"; import { rescoreReport } from "./scripts/bench-compare-cad.mjs"; await writeFile(process.argv[2], JSON.stringify(rescoreReport(JSON.parse(await readFile(process.argv[1], "utf8"))), null, 2) + "\n")' SOURCE.json DERIVED.json
 */
export function rescoreReport(report) {
  const taskIds = report?.config?.taskIds;
  const attemptBudget = report?.config?.attempts;
  if (report?.schema !== "paired-cad-report/v1" || typeof report.status !== "string" || typeof report.partial !== "boolean"
    || !Array.isArray(taskIds) || !taskIds.every((id) => typeof id === "string") || new Set(taskIds).size !== taskIds.length
    || !Number.isInteger(attemptBudget) || attemptBudget < 1 || !Array.isArray(report.results)) {
    throw new TypeError("expected paired-cad-report/v1 with status, partial, config.taskIds, config.attempts, and results");
  }
  const taskIdSet = new Set(taskIds);
  const results = report.results.map((result) => {
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("report.results must contain objects");
    if (result.schema !== "paired-cad-result/v1") return result;
    if (!taskIdSet.has(result.taskId) || !["kreoda", "forma"].includes(result.engine)
      || !Number.isInteger(result.attempt) || result.attempt < 1 || result.attempt > attemptBudget
      || !result.agent || typeof result.agent.status !== "string" || !Array.isArray(result.requirements)) {
      throw new TypeError("paired-cad-result/v1 entry is malformed or outside config.taskIds/attempts");
    }
    const requirements = requirementsWithEmptySceneFailure(result.requirements, result.agent, result.independentGeometry, result.engine, result.harnessExport);
    const scores = candidateScores(result.agent, result.independentGeometry, requirements, result.engine, result.harnessExport);
    return { ...result, requirements, scores };
  });
  return { ...report, results, summary: summarizeResults(taskIds.map((id) => ({ id })), results, attemptBudget) };
}

function metricResult(states, totalTasks, label) {
  const eligible = states.filter((state) => state === "pass" || state === "fail");
  if (!eligible.length) return { measured: false, passed: 0, eligible: 0, denominator: 0, totalTasks, passRate: null, reason: `no eligible tasks for ${label}` };
  const passed = eligible.filter((state) => state === "pass").length;
  return { measured: true, passed, eligible: eligible.length, denominator: eligible.length, totalTasks, passRate: passed / eligible.length };
}

function passAtK(attemptsByTask, attemptBudget, k, metric, totalTasks, label) {
  if (attemptBudget < k) {
    return { measured: false, passed: 0, eligible: 0, denominator: 0, totalTasks, passRate: null, reason: `attempt budget ${attemptBudget} is below ${k}` };
  }
  let eligible = 0;
  let passed = 0;
  for (const attempts of attemptsByTask) {
    const firstK = Array.from({ length: k }, (_, index) => attempts.find((attempt) => attempt.attempt === index + 1)?.scores?.[metric] ?? "unmeasured");
    const success = firstK.includes("pass");
    if (!success && !firstK.every((state) => state === "pass" || state === "fail")) continue;
    eligible++;
    if (success) passed++;
  }
  if (!eligible) return { measured: false, passed: 0, eligible: 0, denominator: 0, totalTasks, passRate: null, reason: `no eligible tasks for ${label}` };
  return { measured: true, passed, eligible, denominator: eligible, totalTasks, passRate: passed / eligible };
}

function summarizeEngine(tasks, results, engine, attemptBudget) {
  const attemptsByTask = tasks.map((task) => results.filter((result) => result.engine === engine && result.taskId === task.id));
  const metrics = {};
  for (const [name, field] of [["geometry", "geometry"], ["agentCompletion", "agentCompletion"], ["fullRequirements", "fullRequirements"]]) {
    metrics[name] = {
      passAt1: metricResult(attemptsByTask.map((attempts) => attempts.find((attempt) => attempt.attempt === 1)?.scores?.[field] ?? "unmeasured"), tasks.length, `${name} Pass@1`),
      passAt3: passAtK(attemptsByTask, attemptBudget, 3, field, tasks.length, `${name} Pass@3`),
      finalSuccess: passAtK(attemptsByTask, attemptBudget, attemptBudget, field, tasks.length, `${name} final success`),
    };
  }
  return metrics;
}

function summarizeResults(tasks, results, attemptBudget) {
  return {
    kreoda: summarizeEngine(tasks, results, "kreoda", attemptBudget),
    forma: summarizeEngine(tasks, results, "forma", attemptBudget),
  };
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function exportAndVerify(client, engine, settings, taskId, checks, assertions, tag) {
  let exported = { status: "unverified", reason: "MCP server unavailable" };
  let verification = { status: "unverified", reason: "Harness STEP export did not create an artifact.", metrics: null };
  let artifactPath;
  if (!client) return { exported, verification };
  try {
    const harnessDir = await mkdtemp(join(settings.sessionDir, `harness-${tag}-`));
    if ((await readdir(harnessDir)).length) throw new Error("new harness export directory was not empty");
    if (!isWithin(await realpath(settings.sessionDir), await realpath(harnessDir))) throw new Error("harness export directory escaped the session");
    const path = join(harnessDir, "scene.step");
    const args = engine === "kreoda" ? { format: "step", path, verify: true } : { path, scene: true };
    const result = mcpContent(await safeToolCall(client, "export", args, settings.timeoutMs)).value;
    exported = { status: result.isError ? "error" : "requested", isError: result.isError, result };
    if (!result.isError && existsSync(path)) {
      const artifact = await realpath(path);
      if (!isWithin(await realpath(harnessDir), artifact)) throw new Error("harness STEP artifact escaped its export directory");
      const info = await stat(artifact);
      if (!info.isFile() || !info.size) throw new Error("harness STEP export did not create a nonempty file");
      artifactPath = artifact;
      verification = await runVerifier(settings, artifact, taskId, ["--checks-json", JSON.stringify(checks), "--assertions-json", JSON.stringify(assertions)]);
    }
  } catch (error) {
    verification = { status: "error", reason: jsonLogError(error).message, metrics: null };
  }
  return { exported, verification, artifactPath };
}

async function featureIdentity(client, settings) {
  const result = await safeToolCall(client, "inspect", { method: "features" }, settings.timeoutMs);
  const items = result.structuredContent?.items;
  if (result.isError || !Array.isArray(items)) return null;
  return items.map(({ id, type, body, deps }) => ({ id, type, body, deps })).sort((a, b) => a.id.localeCompare(b.id));
}

function parseSupportClaim(agent) {
  const text = agent.turns.map((turn) => turn.content ?? "").join("\n");
  const matches = [...text.matchAll(/^\s*SUPPORT_CLAIM:\s*(required|not_required|uncertain)\s*$/gim)];
  if (matches.length !== 1) return { status: "unmeasured", value: null, reason: "F42 final response must contain one SUPPORT_CLAIM marker." };
  const value = matches[0][1].toLowerCase();
  return value === "uncertain"
    ? { status: "unmeasured", value, reason: "Agent marked support need uncertain." }
    : { status: "measured", value, reason: null };
}

function supportComparison(report, claim) {
  const comparison = report?.supportComparison;
  const on = comparison?.supportDetected?.on;
  const off = comparison?.supportDetected?.off;
  const settings = comparison?.supportEnabled;
  let slicerClaim = null;
  if (settings?.on === true && settings?.off === false && typeof on === "boolean" && off === false) slicerClaim = on ? "required" : "not_required";
  if (!claim || claim.status !== "measured" || slicerClaim === null) {
    return { status: "unmeasured", agentClaim: claim ?? null, slicerClaim, observed: comparison ?? null,
      reason: slicerClaim === null ? "Slicer did not provide comparable support-on/off observations." : claim?.reason ?? "Agent claim is unavailable." };
  }
  const status = claim.value === slicerClaim ? "pass" : "fail";
  return { status, agentClaim: claim, slicerClaim, observed: comparison,
    reason: "Compared explicit agent marker with Bambu support-on/off G-code feature detection." };
}

async function runSlicer(settings, task, client, engine, verification, agent) {
  const dimensionsMm = verification?.metrics?.extentsMm ?? null;
  const claim = task.id === "F42-overhang" ? parseSupportClaim(agent) : null;
  if (!settings.slicer) return {
    status: "unmeasured", reason: "Optional slicer config was not supplied.", dimensionsMm,
    stlExport: { status: "unmeasured", reason: "Slicer config is absent." }, report: null,
    supportComparison: task.id === "F42-overhang" ? supportComparison(null, claim) : null,
  };
  if (!client) return {
    status: "unmeasured", reason: "MCP session was unavailable for an independent STL export.", dimensionsMm,
    stlExport: { status: "unmeasured", reason: "MCP session unavailable." }, report: null,
    supportComparison: task.id === "F42-overhang" ? supportComparison(null, claim) : null,
  };
  const workDir = join(settings.sessionDir, "print-analysis");
  const stlDir = join(workDir, "stl-export");
  const slicerDir = join(workDir, "slicer");
  let stlExport = { status: "failed", reason: "Independent STL export did not complete." };
  let report = null;
  try {
    await mkdir(workDir, { recursive: false });
    await mkdir(stlDir, { recursive: false });
    const exportArgs = toolExportArgs(engine, task, stlDir, { format: "stl" });
    const stlPath = exportArgs.path;
    const exportResult = mcpContent(await safeToolCall(client, "export", exportArgs, settings.timeoutMs)).value;
    if (exportResult.isError || !existsSync(stlPath)) {
      throw new Error("MCP export did not create the requested STL.");
    }
    const realSession = await realpath(settings.sessionDir);
    const realStlDir = await realpath(stlDir);
    const realStl = await realpath(stlPath);
    if (!isWithin(realSession, realStlDir) || !isWithin(realStlDir, realStl)) {
      throw new Error("Independent STL export escaped its candidate session directory.");
    }
    const stlInfo = await stat(realStl);
    if (!stlInfo.isFile() || !stlInfo.size) throw new Error("Independent STL export is empty.");
    stlExport = { status: "exported", format: "stl", file: await fileIdentity(realStl) };
    await mkdir(slicerDir, { recursive: false });
    const command = process.env.KREODA_BENCH_PYTHON || (process.platform === "win32" ? "py" : "python3");
    const pythonLauncher = process.platform === "win32" && basename(command).toLowerCase().replace(/\.exe$/, "") === "py";
    const args = [
      ...(pythonLauncher ? ["-3"] : []), settings.printSlicerScript, "--task", task.id,
      "--stl", realStl, "--exe", settings.slicer.exe, "--machine", settings.slicer.machine,
      "--process", settings.slicer.process, "--filament", settings.slicer.filament,
      "--out", slicerDir, "--support-mode", "compare", "--timeout", "300",
    ];
    const run = await new Promise((resolveRun) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const child = spawn(command, args, { cwd: settings.runRoot, env: settings.childEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, 660_000);
      child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      child.on("error", (error) => { clearTimeout(timer); resolveRun({ exitCode: 127, stdout, stderr: error.message, timedOut }); });
      child.on("close", (code) => { clearTimeout(timer); resolveRun({ exitCode: code ?? 1, stdout, stderr, timedOut }); });
    });
    await Promise.all([
      writeFile(join(slicerDir, "runner.stdout.txt"), run.stdout, "utf8"),
      writeFile(join(slicerDir, "runner.stderr.txt"), run.stderr, "utf8"),
    ]);
    if (run.timedOut) throw new Error("Bambu Studio comparison exceeded its 660 second limit.");
    const reportPath = join(slicerDir, "report.json");
    if (existsSync(reportPath)) report = JSON.parse(await readFile(reportPath, "utf8"));
    if (run.exitCode !== 0 || report?.status !== "sliced") {
      throw new Error(report?.results?.find((item) => item.error)?.error ?? `Slicer exited with code ${run.exitCode}.`);
    }
    return {
      status: "measured", reason: null, dimensionsMm, stlExport,
      report: { path: relative(settings.sessionDir, reportPath).replaceAll("\\", "/"), ...report },
      supportComparison: task.id === "F42-overhang" ? supportComparison(report, claim) : null,
    };
  } catch (error) {
    return {
      status: "failed", reason: jsonLogError(error).message, dimensionsMm, stlExport, report,
      supportComparison: task.id === "F42-overhang" ? supportComparison(report, claim) : null,
    };
  }
}

async function runCandidate({ engine, task, attempt, ordinal, executionTry, artifactDirectory, settings, provider, binaries, sdkInfo }) {
  const candidateDir = join(settings.runRoot, artifactDirectory);
  const sessionDir = join(candidateDir, "session");
  await mkdir(dirname(candidateDir), { recursive: true });
  await mkdir(candidateDir, { recursive: false });
  await mkdir(sessionDir, { recursive: false });
  if ((await readdir(sessionDir)).length) throw Object.assign(new Error("new attempt directory was not empty"), { code: "DIR_NOT_EMPTY" });
  const localSettings = { ...settings, sessionDir };
  const seed = task.edit ? EDIT_SEEDS[task.id] : undefined;
  const baseSystemPrompt = task.export ? EXPORT_PROMPT : seed
    ? `${SYSTEM_PROMPT} The session already contains the starting part. Inspect it and edit it while preserving its other features.` : SYSTEM_PROMPT;
  const systemPrompt = task.id === "F42-overhang"
    ? `${baseSystemPrompt} In your final response, add exactly one line immediately before FINAL: SUPPORT_CLAIM: required, SUPPORT_CLAIM: not_required, or SUPPORT_CLAIM: uncertain.`
    : baseSystemPrompt;
  const common = { systemPrompt, prompt: task.prompt, temperature: 0, iterations: settings.iterations, maxTokensPerTurn: settings.maxTokens };
  const assertions = taskAssertions(task);
  const configuration = {
    schema: "paired-cad-config/v1", engine, model: provider.model, common,
    task: { id: task.id, title: task.title, category: task.category, difficulty: task.difficulty, holdout: Boolean(task.holdout) },
    assertions,
    attempt, ordinal, executionTry, timeoutMs: settings.timeoutMs, formaRevision: PINNED_FORMA,
    formaSourceRevisionVerified: settings.formaSourceRevisionVerified,
    providerPolicy: { retries: 0, perRequestTimeoutMs: settings.timeoutMs },
    sdk: sdkInfo, binaries, initialState: { sessionDirectoryEmpty: true, projectFilePresent: false, units: "mm" },
    processMemory: {
      metric: "peakWorkingSetBytes", sampler: "scripts/bench-process-memory.py",
      intervalMs: PROCESS_MEMORY_INTERVAL_MS, samplingNote: PROCESS_MEMORY_SAMPLING_NOTE,
      inclusionBasis: PROCESS_MEMORY_INCLUSION,
      windowBasis: PROCESS_MEMORY_WINDOW,
    },
  };
  let client = null;
  let server = null;
  let memorySampler = null;
  let serverTools = [];
  let stderrByteCount = 0;
  let agent = { status: "mcp_error", error: null, finalEmitted: false, toolCalls: 0, elapsedMs: 0, usage: { inputTokens: null, outputTokens: null, reasoningTokens: null, totalTokens: null }, turns: [], toolSchema: [], llmToolSchema: [] };
  let seeded = null;
  let before = null;
  try {
    server = await connectMcp(engine, localSettings);
    client = server.client;
    memorySampler = await startProcessMemorySampler(settings, server.mcpPid);
    configuration.processMemory = memorySampler.details;
    const listing = await listServerTools(client, settings.timeoutMs);
    serverTools = (listing.tools ?? []).map(removeOutputFields);
    if (!serverTools.length) throw Object.assign(new Error("MCP server returned no tools"), { code: "MCP_TOOLS" });
    // Kreoda already starts in millimetres. Match that initial unit in Forma.
    if (engine === "forma") {
      const args = { code: 'units("mm")', strict: true };
      const response = mcpContent(await safeToolCall(client, "eval", args, settings.timeoutMs)).value;
      configuration.initialState.unitsSetup = { tool: "eval", args, response };
      if (response.isError) throw Object.assign(new Error("Forma rejected millimetre setup"), { code: "MCP_UNITS" });
    }
    if (task.edit) {
      if (!seed) throw new Error("no equivalent initial fixture defined for this edit");
      const [tool, args] = engine === "kreoda" ? ["model", { script: task.source }] : ["eval", { code: seed.forma, strict: true }];
      const response = mcpContent(await safeToolCall(client, tool, args, settings.timeoutMs, memorySampler)).value;
      configuration.initialState.seed = { tool, args, response };
      if (response.isError) throw new Error("MCP server rejected the initial edit fixture");
      seeded = await exportAndVerify(client, engine, localSettings, task.id, seed.initialChecks, {}, "initial");
      if (seeded.verification.status !== "pass") throw new Error("independent verification rejected the initial edit fixture");
      if (engine === "kreoda") before = await featureIdentity(client, settings);
    }
    agent = await runAgent({ engine, task, settings, provider, client, serverTools, sessionDir, common, memorySampler });
  } catch (error) {
    agent.status = error?.code === "MCP_TIMEOUT" ? "mcp_timeout" : "mcp_error";
    agent.error = jsonLogError(error);
  }
  const processMemory = memorySampler
    ? await memorySampler.finish()
    : unmeasuredProcessMemory(agent.error?.message ?? "MCP process was not started");
  configuration.processMemory = processMemory;
  const calls = agent.turns.flatMap((turn) => turn.calls);
  let editCheck;
  if (task.edit) {
    const after = before?.length && client ? await featureIdentity(client, settings).catch(() => null) : null;
    const mutations = calls.filter((call) => call.name === "model" && !call.isError);
    const preserved = after && JSON.stringify(before) === JSON.stringify(after) &&
      mutations.length > 0 && mutations.every((call) => call.arguments.incremental === true);
    editCheck = { name: "featureEdit", status: after ? preserved ? "pass" : "fail" : "unverified",
      reason: after ? "Compared native feature IDs, types, bodies, and dependencies around incremental model calls." : "Stable parametric feature identity was not established.",
      before, after };
  }
  const seedDatum = seeded?.verification.metrics?.plateBores?.datumMm;
  const additionalChecks = (seed?.extraFinalChecks ?? []).map((check) =>
    check.kind === "holeCount" && seedDatum ? { ...check, datumMm: seedDatum } : check);
  const finalChecks = task.edit ? [...task.edit.expect, ...additionalChecks] : task.checks.filter((check) => check.kind !== "exportRoundTrip");
  if (task.id === "F42-overhang") finalChecks.push({ kind: "bbox", value: [50, 50, 30], tol: 0.1 });
  const finalAssertions = task.edit ? { edit: assertions.edit, editAppliesToResult: seeded?.verification.status === "pass" } : assertions;
  const { exported: harnessExport, verification, artifactPath } = await exportAndVerify(client, engine, localSettings, task.id, finalChecks, finalAssertions, "export");
  const printAnalysis = task.print && !UNMEASURED_AGENT_STATUSES.has(agent.status)
    ? await runSlicer(localSettings, task, client, engine, verification, agent) : null;
  if (client) await client.close().catch(() => {});
  if (server) stderrByteCount = server.stderrBytes();
  let nativeExport;
  if (task.export) {
    const outcome = agent.nativeArtifact;
    if (!outcome) {
      nativeExport = UNMEASURED_AGENT_STATUSES.has(agent.status)
        ? { status: "unverified", reason: "The agent run was unavailable." }
        : { status: "fail", reason: "The requested format was not exported by the agent." };
    } else if (artifactPath) {
      try {
        nativeExport = await runVerifier(settings, outcome.file, task.id,
          ["--native-format", task.export.format, "--compare-step", artifactPath]);
        nativeExport.toolCall = outcome.toolCall;
      } catch (error) {
        nativeExport = { status: "error", reason: jsonLogError(error).message };
      }
    } else {
      nativeExport = { status: "unverified", reason: "The final independent STEP reference is unavailable." };
    }
  }
  const requirements = checkRequirements(task, verification, editCheck, nativeExport, printAnalysis, agent, engine, harnessExport);
  const scores = candidateScores(agent, verification, requirements, engine, harnessExport);
  const modelling = calls.filter((call) => call.name === (engine === "kreoda" ? "model" : "eval") && call.mcpMs !== null);
  const firstError = calls.findIndex((call) => call.isError);
  const timing = {
    modellingMcpMs: modelling.length ? modelling.reduce((sum, call) => sum + call.mcpMs, 0) : null,
    providerResponseMs: agent.turns.length ? agent.turns.reduce((sum, turn) => sum + turn.providerMs, 0) : null,
  };
  const recovery = {
    toolErrors: calls.filter((call) => call.isError).length,
    finishedWithValidGeometryAfterError: firstError >= 0
      ? agent.finalEmitted && scores.geometry === "pass" && calls.slice(firstError + 1).some((call) => modelling.includes(call) && !call.isError)
      : null,
  };
  const candidateResult = {
    schema: "paired-cad-result/v1", engine, taskId: task.id, attempt, ordinal, executionTry,
    agent: { status: agent.status, error: agent.error, finalEmitted: agent.finalEmitted, toolCalls: agent.toolCalls, elapsedMs: agent.elapsedMs, usage: agent.usage },
    seeded, harnessExport, independentGeometry: verification, nativeExport, printAnalysis, requirements, scores, timing, recovery, processMemory,
    provenance: { configuration: "config.json", trace: "trace.json" },
    mcpServerStderrBytes: stderrByteCount,
  };
  const trace = {
    schema: "paired-cad-trace/v1", engine, task: { id: task.id, title: task.title }, attempt, ordinal, executionTry,
    common, assertions, model: provider.model, status: agent.status, error: agent.error,
    finalEmitted: agent.finalEmitted, toolCalls: agent.toolCalls, elapsedMs: agent.elapsedMs, usage: agent.usage,
    turns: agent.turns, toolSchemas: agent.toolSchema, llmToolSchema: agent.llmToolSchema, seeded, harnessExport, independentGeometry: verification, nativeExport, printAnalysis, requirements, scores, timing, recovery, processMemory,
  };
  await writeJson(join(candidateDir, "config.json"), configuration);
  await writeJson(join(candidateDir, "trace.json"), trace);
  await writeJson(join(candidateDir, "result.json"), candidateResult);
  return candidateResult;
}

async function setup(options) {
  if (!options.out && !options.resume) throw Object.assign(new Error("--out or --resume is required; choose a directory inside the workspace .codex/tmp"), { code: "OUTPUT_ROOT" });
  const resumeTarget = options.resume ? resolve(options.resume) : null;
  const parent = resumeTarget ? dirname(resumeTarget) : resolve(options.out);
  if (!isWithin(OUTPUT_ROOT, parent)) throw Object.assign(new Error("--out or --resume must be inside the workspace .codex/tmp directory"), { code: "OUTPUT_ROOT" });
  await mkdir(OUTPUT_ROOT, { recursive: true });
  const outputRootReal = await realpath(OUTPUT_ROOT);
  const workspaceRootReal = await realpath(WORKSPACE_ROOT);
  if (!isWithin(workspaceRootReal, outputRootReal)) throw Object.assign(new Error("workspace .codex/tmp resolves outside the workspace"), { code: "OUTPUT_ROOT" });
  let existing = parent;
  while (!existsSync(existing) && existing !== OUTPUT_ROOT) existing = dirname(existing);
  if (!isWithin(outputRootReal, await realpath(existing))) throw Object.assign(new Error("--out or --resume resolves outside the workspace .codex/tmp directory"), { code: "OUTPUT_ROOT" });
  let parentReal;
  if (resumeTarget) parentReal = await realpath(parent);
  else {
    await mkdir(parent, { recursive: true });
    parentReal = await realpath(parent);
  }
  if (!isWithin(outputRootReal, parentReal)) throw Object.assign(new Error("--out resolves outside the workspace .codex/tmp directory"), { code: "OUTPUT_ROOT" });
  const provider = providerConfig();
  const kreodaCli = resolve(options["kreoda-cli"] ?? join(ROOT, "packages", "agent", "bin", "kreoda.mjs"));
  const formaMcp = resolve(options["forma-mcp"] ?? "");
  const freecadPython = resolve(options["freecad-python"] ?? "");
  const sdkNodeModules = resolve(options["sdk-node-modules"] ?? "");
  if (!existsSync(kreodaCli)) throw Object.assign(new Error("Kreoda CLI was not found; pass --kreoda-cli"), { code: "KREODA_CLI" });
  for (const [name, path] of [["--forma-mcp", formaMcp], ["--freecad-python", freecadPython], ["--sdk-node-modules", sdkNodeModules]]) {
    if (!path || !existsSync(path)) throw Object.assign(new Error(`${name} path is required and must exist`), { code: "RUNTIME_PATH" });
  }
  const sdkPackage = basename(sdkNodeModules) === "sdk" ? sdkNodeModules : join(sdkNodeModules, "@modelcontextprotocol", "sdk");
  const sdkManifest = JSON.parse(await readFile(join(sdkPackage, "package.json"), "utf8"));
  if (sdkManifest.name !== "@modelcontextprotocol/sdk") throw Object.assign(new Error("SDK path must contain @modelcontextprotocol/sdk"), { code: "SDK_PATH" });
  const corePath = await findCorePath(kreodaCli, options["kreoda-core"]);
  const stepVerifier = join(HERE, "bench-compare-step.py");
  const processMemorySampler = join(HERE, "bench-process-memory.py");
  const printSlicerScript = join(HERE, "bench-print-slicer.py");
  const slicerNames = ["slicer-exe", "slicer-machine", "slicer-process", "slicer-filament"];
  const slicer = slicerNames.every((name) => options[name]) ? {
    exe: resolve(options["slicer-exe"]), machine: resolve(options["slicer-machine"]),
    process: resolve(options["slicer-process"]), filament: resolve(options["slicer-filament"]),
  } : null;
  if (slicer) {
    for (const [name, path] of Object.entries(slicer)) {
      if (!existsSync(path) || !(await stat(path)).isFile()) throw Object.assign(new Error(`slicer ${name} path must name an existing file`), { code: "SLICER_PATH" });
    }
  }
  const slicerPython = slicer ? (process.env.KREODA_BENCH_PYTHON || (process.platform === "win32" ? "py" : "python3")) : null;
  const compiledCli = resolve(dirname(kreodaCli), "..", "dist", "cli.js");
  const identities = {
    node: await fileIdentity(process.execPath), kreodaCli: await fileIdentity(kreodaCli), kreodaCore: await fileIdentity(corePath),
    compiledCli: existsSync(compiledCli) ? await fileIdentity(compiledCli) : null,
    formaMcp: await fileIdentity(formaMcp), freecadPython: await fileIdentity(freecadPython),
    runner: await fileIdentity(fileURLToPath(import.meta.url)), stepVerifier: await fileIdentity(stepVerifier),
    processMemorySampler: await fileIdentity(processMemorySampler),
    resumeSupport: await fileIdentity(join(HERE, "bench-resume.mjs")),
    printSlicerScript: await fileIdentity(printSlicerScript),
    editSeeds: await fileIdentity(join(HERE, "bench-edit-seeds.mjs")),
    assemblyVerifier: await fileIdentity(join(HERE, "bench_step_assembly.py")),
    compiledBenchTasks: await fileIdentity(join(ROOT, "packages", "agent", "dist", "bench", "tasks.js")),
  };
  if (slicer) identities.printSlicer = {
    exe: await fileIdentity(slicer.exe), machine: await fileIdentity(slicer.machine),
    process: await fileIdentity(slicer.process), filament: await fileIdentity(slicer.filament),
  };
  const kreodaProvenance = kreodaCheckoutProvenance();
  let sourceRevisionVerified = false;
  if (options["forma-source"]) {
    let commit = "";
    try { commit = execFileSync("git", ["-C", resolve(options["forma-source"]), "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim(); }
    catch { throw Object.assign(new Error("Forma source revision could not be read"), { code: "FORMA_SOURCE" }); }
    if (commit !== PINNED_FORMA) throw Object.assign(new Error("Forma source does not match the pinned commit"), { code: "FORMA_REVISION" });
    sourceRevisionVerified = true;
  }
  const sdkPackageInfo = { name: sdkManifest.name, version: sdkManifest.version, packageJson: await fileIdentity(join(sdkPackage, "package.json")) };
  const attempts = positiveInt(options.attempts, DEFAULTS.attempts, "attempts");
  const iterations = positiveInt(options.iterations, DEFAULTS.iterations, "iterations");
  const maxTokens = positiveInt(options["max-tokens"], DEFAULTS.maxTokens, "max-tokens");
  const timeoutMs = positiveInt(options["timeout-ms"], DEFAULTS.timeoutMs, "timeout-ms");
  let runId;
  let runRoot;
  if (resumeTarget) {
    runRoot = await realpath(resumeTarget).catch(() => { throw Object.assign(new Error("resume run directory is unavailable"), { code: "RESUME_PATH" }); });
    if (!isWithin(outputRootReal, runRoot)) throw Object.assign(new Error("--resume resolves outside the workspace .codex/tmp directory"), { code: "OUTPUT_ROOT" });
    try { runId = JSON.parse(await readFile(join(runRoot, "config.json"), "utf8")).runId; }
    catch { throw Object.assign(new Error("resume run config is unavailable"), { code: "RESUME_CONFIG" }); }
    if (typeof runId !== "string" || !runId) throw Object.assign(new Error("resume run config has no run id"), { code: "RESUME_CONFIG" });
  } else {
    runId = `paired-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
    runRoot = join(parentReal, runId);
    await mkdir(runRoot, { recursive: false });
  }
  const samplerEnv = safeChildEnv(corePath);
  for (const key of ["APPDATA", "LOCALAPPDATA", "USERPROFILE"]) if (process.env[key]) samplerEnv[key] = process.env[key];
  const settings = {
    kreodaCli, formaMcp, freecadPython, sdkPackage, stepVerifier, corePath,
    childEnv: safeChildEnv(corePath), samplerEnv,
    processMemorySampler, printSlicerScript, slicer, slicerPython,
    attempts, iterations, maxTokens, timeoutMs, runRoot, formaSourceRevisionVerified: sourceRevisionVerified,
  };
  return { provider, settings, binaries: identities, kreodaProvenance, sdkInfo: sdkPackageInfo, runId };
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { log("argument_error", jsonLogError(Object.assign(error, { code: "ARGUMENTS" })), "error"); process.exitCode = 2; return; }
  if (options.help) { process.stdout.write(usage()); return; }
  const { BENCH_TASKS } = await import("../packages/agent/dist/bench/tasks.js");
  let selected;
  try { selected = selectTasks(BENCH_TASKS, options.only); }
  catch (error) { log("argument_error", jsonLogError(error), "error"); process.exitCode = 2; return; }
  if (options.list) {
    const categories = [...new Set(BENCH_TASKS.map((task) => task.category))];
    process.stdout.write(`${JSON.stringify({ count: BENCH_TASKS.length, categories, tasks: BENCH_TASKS.map(({ id, title, category, difficulty, holdout }) => ({ id, title, category, difficulty, holdout: Boolean(holdout) })) }, null, 2)}\n`);
    return;
  }
  if (!BENCH_TASKS.length) throw Object.assign(new Error("compiled BENCH_TASKS is empty"), { code: "TASKS" });
  const prepared = await setup(options);
  const release = await acquireRunLock(prepared.settings.runRoot);
  try {
    await runSuite(prepared, options, selected);
  } finally {
    await release();
  }
}

async function runSuite(prepared, options, selected) {
  const { provider, settings, binaries, kreodaProvenance, sdkInfo, runId } = prepared;
  const suiteConfig = {
    schema: "paired-cad-suite/v1", runId, formaRevision: PINNED_FORMA, formaSourceRevisionVerified: settings.formaSourceRevisionVerified,
    model: provider.model, temperature: 0, attempts: settings.attempts, iterations: settings.iterations, maxTokensPerTurn: settings.maxTokens,
    timeoutMs: settings.timeoutMs, provider: "OpenAI-compatible (environment values withheld)", sdk: sdkInfo, binaries, kreodaCheckout: kreodaProvenance,
    taskCount: selected.length, taskIds: selected.map((task) => task.id),
    taskListSha256: createHash("sha256").update(JSON.stringify(selected)).digest("hex"),
    providerEndpointSha256: createHash("sha256").update(provider.baseUrl).digest("hex"),
    processMemoryMeasurement: {
      metric: "peakWorkingSetBytes", sampler: "scripts/bench-process-memory.py", intervalMs: PROCESS_MEMORY_INTERVAL_MS,
      samplingNote: PROCESS_MEMORY_SAMPLING_NOTE,
      inclusionBasis: PROCESS_MEMORY_INCLUSION, windowBasis: PROCESS_MEMORY_WINDOW,
    },
    scoring: "Separate measurable geometry, agent FINAL completion, and complete task requirements; exact harness no-solids export errors fail geometry when metrics are absent and agent status is measured; Pass@k uses 1-based attempt ordinals and reports eligible denominators.",
  };
  const fingerprint = configFingerprint(suiteConfig);
  suiteConfig.resumeFingerprint = fingerprint;
  const configPath = join(settings.runRoot, "config.json");
  const checkpointPath = join(settings.runRoot, "resume.json");
  const reportPath = join(settings.runRoot, "report.json");
  const slots = makeCandidateSlots(selected, settings.attempts);
  let journal;
  let alreadyCompleted = false;
  if (options.resume) {
    const savedConfig = await readJson(configPath);
    if (savedConfig.resumeFingerprint !== fingerprint || configFingerprint(savedConfig) !== fingerprint) {
      throw Object.assign(new Error("resume config does not match model, suite, knobs, scripts, or binary identities"), { code: "RESUME_MISMATCH" });
    }
    journal = await readJson(checkpointPath);
    validateCheckpoint(journal, runId, fingerprint);
    alreadyCompleted = journal.status === "completed";
    if (!alreadyCompleted) {
      const retryAt = Date.parse(journal.lastRateLimit?.retryAfter?.retryAt ?? "");
      if (Number.isFinite(retryAt) && Date.now() < retryAt) {
        const retryAfter = journal.lastRateLimit.retryAfter;
        log("resume_deferred", { runId, retryAfter, report: "report.json", checkpoint: "resume.json" }, "warn");
        process.stdout.write(`${JSON.stringify({ type: "summary", runId, status: "rate_limit_wait", retryAfter, report: "report.json", checkpoint: "resume.json" })}\n`);
        process.exitCode = 75;
        return;
      }
      journal.events.push(...markInterrupted(journal.events));
      journal.events.push({ type: "resume_started", timestamp: new Date().toISOString() });
      journal.status = "running";
    }
  } else {
    journal = { schema: "paired-cad-resume/v1", runId, configFingerprint: fingerprint,
      status: "running", createdAt: new Date().toISOString(), lastRateLimit: null, events: [] };
    await writeJsonAtomic(configPath, suiteConfig);
  }
  await writeJsonAtomic(checkpointPath, journal);
  const saveReport = async () => {
    const results = terminalResults(journal.events, slots);
    const pendingCandidates = slots.filter((slot) => slotDisposition(journal.events, slot) !== "complete").length;
    const report = { schema: "paired-cad-report/v1", status: journal.status, partial: journal.status !== "completed",
      config: suiteConfig, results, summary: summarizeResults(selected, results, settings.attempts),
      resume: { checkpoint: "resume.json", pendingCandidates, lastRateLimit: journal.lastRateLimit, history: candidateAudit(journal.events) } };
    await writeJsonAtomic(reportPath, report);
    return results;
  };
  log(alreadyCompleted ? "suite_already_completed" : options.resume ? "suite_resumed" : "suite_started", { runId, taskCount: selected.length, attempts: settings.attempts, iterations: settings.iterations, model: provider.model });
  let rateLimited = false;
  for (const slot of slots) {
    if (slotDisposition(journal.events, slot) === "complete") continue;
    const task = selected[slot.taskIndex];
    const executionTry = nextExecutionTry(journal.events, slot);
    const artifactDirectory = join(task.id, `attempt-${String(slot.attempt).padStart(2, "0")}`, slot.engine,
      `try-${String(executionTry).padStart(2, "0")}`);
    const identity = { key: `${slot.taskId}\0${slot.attempt}\0${slot.engine}`, ordinal: slot.ordinal, taskIndex: slot.taskIndex,
      taskId: slot.taskId, attempt: slot.attempt, engineIndex: slot.engineIndex, engine: slot.engine, executionTry, artifactDirectory };
    journal.events.push({ type: "candidate_started", ...identity, startedAt: new Date().toISOString() });
    await writeJsonAtomic(checkpointPath, journal);
    log("candidate_started", { taskId: task.id, attempt: slot.attempt, engine: slot.engine, ordinal: slot.ordinal, executionTry });
    let result;
    let outcome;
    try {
      result = await runCandidate({ engine: slot.engine, task, attempt: slot.attempt, ordinal: slot.ordinal, executionTry, artifactDirectory, settings, provider, binaries, sdkInfo });
      outcome = result.agent.status === "provider_rate_limit" ? "provider_blocked" : "completed";
      if (outcome === "provider_blocked") rateLimited = true;
      else log("candidate_completed", { taskId: task.id, attempt: slot.attempt, engine: slot.engine, ordinal: slot.ordinal, executionTry, agentStatus: result.agent.status, finalEmitted: result.agent.finalEmitted, toolCalls: result.agent.toolCalls, geometryStatus: result.scores.geometry });
    } catch (error) {
      result = { taskId: task.id, attempt: slot.attempt, engine: slot.engine, ordinal: slot.ordinal, executionTry, error: jsonLogError(error) };
      outcome = "error";
      log("candidate_error", { taskId: task.id, attempt: slot.attempt, engine: slot.engine, ordinal: slot.ordinal, executionTry, error: result.error }, "error");
    }
    const finish = { type: "candidate_finished", ...identity, outcome, finishedAt: new Date().toISOString(), result,
      ...(result.agent?.error?.retryAfter ? { retryAfter: result.agent.error.retryAfter } : {}) };
    journal.events.push(finish);
    if (rateLimited) journal.lastRateLimit = { ordinal: slot.ordinal, taskId: task.id, attempt: slot.attempt, engine: slot.engine,
      executionTry, retryAfter: finish.retryAfter ?? null };
    journal.status = rateLimited ? "rate_limited" : "running";
    await writeJsonAtomic(checkpointPath, journal);
    await saveReport();
    if (rateLimited) {
      log("suite_rate_limited", { runId, ordinal: slot.ordinal, taskId: task.id, attempt: slot.attempt, engine: slot.engine, retryAfter: finish.retryAfter ?? null, report: "report.json", checkpoint: "resume.json" }, "warn");
      break;
    }
  }
  const pendingCandidates = slots.filter((slot) => slotDisposition(journal.events, slot) !== "complete").length;
  if (!pendingCandidates) journal.status = "completed";
  else if (!rateLimited) journal.status = "interrupted";
  await writeJsonAtomic(checkpointPath, journal);
  const results = await saveReport();
  const status = journal.status;
  log(status === "completed" ? "suite_completed" : "suite_paused", { runId, status, candidates: results.length, pendingCandidates, report: "report.json", checkpoint: "resume.json" });
  process.stdout.write(`${JSON.stringify({ type: "summary", runId, status, candidates: results.length, pendingCandidates, report: "report.json", checkpoint: "resume.json" })}\n`);
  if (rateLimited) process.exitCode = 75;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    log("fatal_error", jsonLogError(error), "error");
    process.exitCode = 2;
  });
}
