import type { ChatRequest, Message, Provider, StreamEvent, ToolCall, Usage } from "../types.ts";
import { redactSecrets, truncate } from "../util/format.ts";
import { parseSSE } from "../util/sse.ts";
import { VERSION } from "../version.ts";
import { ProviderError } from "./errors.ts";
import {
  fetchWithRetry,
  RequestTimeoutError,
  retryConfigFromEnv,
  type FetchWithRetryResult,
  type RetryConfig,
} from "./http.ts";

export interface OpenAIProviderOptions {
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  /** Optional header that receives ChatRequest.sessionId (for example x-opencode-session). */
  sessionHeader?: string;
  /** Whether to send effort as reasoning_effort (default true; false for endpoints that reject it). */
  effortEnabled?: boolean;
  /** Request timeout/retry overrides (defaults come from KERN_* env vars). */
  retry?: Partial<RetryConfig>;
}

function parseArguments(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function mapOpenAIMessages(system: string, messages: Message[]): unknown[] {
  const out: unknown[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
      continue;
    }
    if (m.role === "assistant") {
      const wire: Record<string, unknown> = {
        role: "assistant",
        content: m.content.length > 0 ? m.content : null,
      };
      if (m.toolCalls && m.toolCalls.length > 0) {
        wire.tool_calls = m.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments || "{}" },
        }));
      }
      out.push(wire);
      continue;
    }
    out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
  }
  return out;
}

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

export class OpenAIProvider implements Provider {
  readonly id = "openai";
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly sessionHeader?: string;
  private readonly effortEnabled: boolean;
  private readonly retry: RetryConfig;

  constructor(opts: OpenAIProviderOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.extraHeaders = opts.headers ?? {};
    if (opts.sessionHeader) this.sessionHeader = opts.sessionHeader;
    this.effortEnabled = opts.effortEnabled ?? true;
    this.retry = retryConfigFromEnv(process.env, opts.retry);
  }

  async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
    const url = `${this.baseUrl}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": `kern/${VERSION}`,
      ...this.extraHeaders,
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (this.sessionHeader && req.sessionId) headers[this.sessionHeader] = req.sessionId;

    const body = {
      model: req.model,
      stream: true,
      messages: mapOpenAIMessages(req.system, req.messages),
      tools: req.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      })),
      ...(req.effort && this.effortEnabled ? { reasoning_effort: req.effort } : {}),
    };

    let result: FetchWithRetryResult;
    try {
      result = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: req.signal ?? null,
        },
        this.retry,
        req.onRetry,
      );
    } catch (error) {
      if (req.signal?.aborted) throw new ProviderError("request aborted");
      if (error instanceof RequestTimeoutError) throw new ProviderError(error.message);
      const message = error instanceof Error ? redactSecrets(error.message, [this.apiKey]) : "";
      throw new ProviderError(message ? `provider request failed: ${message}` : "provider request failed");
    }
    const res = result.response;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      result.dispose();
      throw new ProviderError(
        `provider request failed (${res.status}): ${truncate(redactSecrets(text.trim(), [this.apiKey]), 400)}`,
        res.status,
      );
    }
    if (!res.body) {
      result.dispose();
      throw new ProviderError("provider returned an empty response body");
    }

    const pending = new Map<number, PendingToolCall>();
    try {
      for await (const data of parseSSE(res.body, req.signal)) {
        if (data === "[DONE]") break;
        let json: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(data);
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          json = parsed as Record<string, unknown>;
        } catch {
          continue;
        }

        if (json.error) {
          const err = json.error as Record<string, unknown>;
          const message = redactSecrets(
            typeof err.message === "string" ? err.message : "provider stream error",
            [this.apiKey],
          );
          throw new ProviderError(message);
        }

        if (json.usage && typeof json.usage === "object") {
          const u = json.usage as Record<string, unknown>;
          const usage: Usage = {};
          if (typeof u.prompt_tokens === "number") usage.inputTokens = u.prompt_tokens;
          if (typeof u.completion_tokens === "number") usage.outputTokens = u.completion_tokens;
          const details = u.prompt_tokens_details as Record<string, unknown> | undefined;
          if (details && typeof details.cached_tokens === "number") usage.cacheReadTokens = details.cached_tokens;
          yield { type: "usage", usage };
        }

        const choices = json.choices;
        if (!Array.isArray(choices)) continue;
        const choice = choices[0] as Record<string, unknown> | undefined;
        const delta = choice?.delta as Record<string, unknown> | undefined;
        if (!delta) continue;

        if (typeof delta.content === "string" && delta.content.length > 0) {
          yield { type: "text", text: delta.content };
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const rawCall of delta.tool_calls) {
            if (rawCall === null || typeof rawCall !== "object") continue;
            const call = rawCall as Record<string, unknown>;
            const index = typeof call.index === "number" ? call.index : 0;
            let current = pending.get(index);
            if (!current) {
              current = { id: "", name: "", arguments: "" };
              pending.set(index, current);
            }
            if (typeof call.id === "string" && call.id) current.id = call.id;
            const fn = call.function as Record<string, unknown> | undefined;
            if (fn) {
              if (typeof fn.name === "string") current.name += fn.name;
              if (typeof fn.arguments === "string") current.arguments += fn.arguments;
            }
          }
        }
      }

      const indices = [...pending.keys()].sort((a, b) => a - b);
      for (const index of indices) {
        const call = pending.get(index);
        if (!call || !call.name) continue;
        const finished: ToolCall = {
          id: call.id || `call_${index}`,
          name: call.name,
          arguments: call.arguments || "{}",
        };
        // Validate/normalize JSON only; the raw string is sent back/recorded.
        parseArguments(finished.arguments);
        yield { type: "tool_call", call: finished };
      }
    } catch (error) {
      if (req.signal?.aborted) throw new ProviderError("request aborted");
      if (error instanceof ProviderError) {
        const message = redactSecrets(error.message, [this.apiKey]);
        throw message === error.message ? error : new ProviderError(message, error.status);
      }
      if (error instanceof RequestTimeoutError) throw new ProviderError(error.message);
      const message = error instanceof Error ? redactSecrets(error.message, [this.apiKey]) : "";
      throw new ProviderError(message ? `provider stream failed: ${message}` : "provider stream failed");
    } finally {
      result.dispose();
    }
  }
}
