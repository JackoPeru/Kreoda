import type { McpOptions } from "../mcp/server.js";
import { MCP_TOOLS } from "../spec/catalog.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
  name?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
}

export interface ChatProvider {
  readonly id: string;
  readonly model: string;
  chat(messages: ChatMessage[], tools: unknown[], signal?: AbortSignal): Promise<ChatResult>;
}

export interface ProviderConfig {
  baseUrl?: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

/** OpenAI-compatible provider; works with Ollama, vLLM, llama.cpp, LM Studio,
 * OpenRouter and hosted OpenAI-compatible endpoints. */
export class OpenAICompatibleProvider implements ChatProvider {
  readonly id = "openai-compatible";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly temperature: number;
  private readonly maxTokens: number;
  private readonly timeoutMs: number;

  constructor(cfg: ProviderConfig) {
    this.model = cfg.model;
    this.baseUrl = (cfg.baseUrl ?? process.env["KREODA_LLM_BASE_URL"] ?? "http://127.0.0.1:11434/v1").replace(/\/$/, "");
    this.apiKey = cfg.apiKey ?? process.env["KREODA_LLM_API_KEY"];
    this.temperature = cfg.temperature ?? 0;
    this.maxTokens = cfg.maxTokens ?? 4096;
    this.timeoutMs = cfg.timeoutMs ?? 180_000;
  }

  async chat(messages: ChatMessage[], tools: unknown[], signal?: AbortSignal): Promise<ChatResult> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.model,
          messages: messages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
            ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
          })),
          tools: tools.map((t) => ({ type: "function", function: t })),
          tool_choice: "auto",
          temperature: this.temperature,
          max_tokens: this.maxTokens,
        }),
        signal: ctrl.signal,
      });
    } catch (error) {
      const e = error as Error;
      throw new Error(`LLM endpoint ${this.baseUrl} unreachable: ${e.name === "AbortError" ? `timeout after ${this.timeoutMs} ms` : e.message}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`LLM ${res.status}: ${body.slice(0, 500)}`);
    }
    const body = (await res.json()) as {
      choices?: { message?: { content?: string; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const message = body.choices?.[0]?.message;
    const content = message?.content ?? "";
    const toolCalls: ToolCall[] = (message?.tool_calls ?? []).map((c, i) => ({
      id: c.id ?? `call_${i}`,
      type: "function",
      function: { name: c.function?.name ?? "", arguments: c.function?.arguments ?? "{}" },
    }));
    return {
      content,
      toolCalls,
      ...(body.usage
        ? {
            usage: {
              ...(body.usage.prompt_tokens !== undefined ? { promptTokens: body.usage.prompt_tokens } : {}),
              ...(body.usage.completion_tokens !== undefined ? { completionTokens: body.usage.completion_tokens } : {}),
              ...(body.usage.total_tokens !== undefined ? { totalTokens: body.usage.total_tokens } : {}),
            },
          }
        : {}),
    };
  }
}

/** Deterministic offline provider for tests and CI: replays a fixed sequence
 * of tool calls, then FINAL. It is not an AI model and is never reported as a
 * live agent benchmark result. */
export class ScriptedProvider implements ChatProvider {
  readonly id = "scripted";
  readonly model = "scripted";
  private cursor = 0;
  constructor(
    private readonly script: { tool: string; args: Record<string, unknown>; text?: string }[],
    readonly finalText = "FINAL",
  ) {}
  async chat(): Promise<ChatResult> {
    const step = this.script[this.cursor++];
    if (!step) return { content: this.finalText, toolCalls: [] };
    return {
      content: step.text ?? "",
      toolCalls: [{ id: `script_${this.cursor}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }],
    };
  }
}

export function OpenAIConfigFromEnv(model?: string): ChatProvider {
  const configured = model ?? process.env["KREODA_LLM_MODEL"];
  if (!configured) {
    throw Object.assign(
      new Error("no LLM model configured: set KREODA_LLM_MODEL (or pass --model) and KREODA_LLM_BASE_URL for an OpenAI-compatible endpoint"),
      { code: "AGENT_CONFIG" },
    );
  }
  return new OpenAICompatibleProvider({
    model: configured,
    ...(process.env["KREODA_LLM_BASE_URL"] ? { baseUrl: process.env["KREODA_LLM_BASE_URL"] } : {}),
    ...(process.env["KREODA_LLM_API_KEY"] ? { apiKey: process.env["KREODA_LLM_API_KEY"] } : {}),
    ...(process.env["KREODA_LLM_TIMEOUT_MS"] ? { timeoutMs: Number(process.env["KREODA_LLM_TIMEOUT_MS"]) } : {}),
  });
}

export function toolsForOpenAI(): unknown[] {
  return MCP_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
  }));
}

export interface AgentProviderOptions extends McpOptions {
  provider?: ChatProvider;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  maxIterations?: number;
  maxTokens?: number;
  timeBudgetMs?: number;
  temperature?: number;
}
