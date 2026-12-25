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

export interface AnthropicProviderOptions {
  baseUrl: string;
  apiKey: string;
  /** Optional header that receives ChatRequest.sessionId (for custom providers). */
  sessionHeader?: string;
  /** Whether to send output_config.effort (default true; false for endpoints/models that reject it). */
  effortEnabled?: boolean;
  /** Request timeout/retry overrides (defaults come from KERN_* env vars). */
  retry?: Partial<RetryConfig>;
}

interface AnthropicBlock {
  type: string;
  [key: string]: unknown;
}

interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicBlock[];
}

function parseInput(raw: string): Record<string, unknown> {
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

export function mapAnthropicMessages(messages: Message[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  const push = (role: "user" | "assistant", blocks: AnthropicBlock[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      push("user", [{ type: "text", text: message.content }]);
      continue;
    }
    if (message.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      if (message.content.length > 0) blocks.push({ type: "text", text: message.content });
      for (const call of message.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: call.id, name: call.name, input: parseInput(call.arguments) });
      }
      push("assistant", blocks);
      continue;
    }
    const block: AnthropicBlock = {
      type: "tool_result",
      tool_use_id: message.toolCallId,
      content: message.content,
    };
    if (message.isError) block.is_error = true;
    push("user", [block]);
  }
  return out;
}

interface PendingToolUse {
  id: string;
  name: string;
  json: string;
}

export class AnthropicProvider implements Provider {
  readonly id = "anthropic";
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly sessionHeader?: string;
  private readonly effortEnabled: boolean;
  private readonly retry: RetryConfig;

  constructor(opts: AnthropicProviderOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    if (opts.sessionHeader) this.sessionHeader = opts.sessionHeader;
    this.effortEnabled = opts.effortEnabled ?? true;
    this.retry = retryConfigFromEnv(process.env, opts.retry);
  }

  private endpoint(): string {
    return this.baseUrl.endsWith("/v1") ? `${this.baseUrl}/messages` : `${this.baseUrl}/v1/messages`;
  }

  async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
    const body = {
      model: req.model,
      max_tokens: 8192,
      system: req.system,
      stream: true,
      messages: mapAnthropicMessages(req.messages),
      tools: req.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      })),
      ...(req.effort && this.effortEnabled ? { output_config: { effort: req.effort } } : {}),
    };

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": `kern/${VERSION}`,
      "x-api-key": this.apiKey,
      "anthropic-version": "2023-06-01",
    };
    if (this.sessionHeader && req.sessionId) headers[this.sessionHeader] = req.sessionId;

    let result: FetchWithRetryResult;
    try {
      result = await fetchWithRetry(
        this.endpoint(),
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

    const pending = new Map<number, PendingToolUse>();
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens: number | undefined;

    try {
      for await (const data of parseSSE(res.body, req.signal)) {
        let event: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(data);
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          event = parsed as Record<string, unknown>;
        } catch {
          continue;
        }

        const type = typeof event.type === "string" ? event.type : "";
        if (type === "error") {
          const err = event.error as Record<string, unknown> | undefined;
          throw new ProviderError(
            redactSecrets(
              typeof err?.message === "string" ? err.message : "anthropic stream error",
              [this.apiKey],
            ),
          );
        }
        if (type === "message_start") {
          const message = event.message as Record<string, unknown> | undefined;
          const usage = message?.usage as Record<string, unknown> | undefined;
          if (usage) {
            if (typeof usage.input_tokens === "number") inputTokens = usage.input_tokens;
            if (typeof usage.cache_read_input_tokens === "number") cacheReadTokens = usage.cache_read_input_tokens;
          }
          continue;
        }
        if (type === "content_block_start") {
          const index = typeof event.index === "number" ? event.index : 0;
          const block = event.content_block as Record<string, unknown> | undefined;
          if (block?.type === "tool_use") {
            pending.set(index, {
              id: typeof block.id === "string" ? block.id : `tool_${index}`,
              name: typeof block.name === "string" ? block.name : "",
              json: "",
            });
          }
          continue;
        }
        if (type === "content_block_delta") {
          const index = typeof event.index === "number" ? event.index : 0;
          const delta = event.delta as Record<string, unknown> | undefined;
          if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
            yield { type: "text", text: delta.text };
          } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
            const item = pending.get(index);
            if (item) item.json += delta.partial_json;
          }
          continue;
        }
        if (type === "message_delta") {
          const usage = event.usage as Record<string, unknown> | undefined;
          if (usage && typeof usage.output_tokens === "number") outputTokens = usage.output_tokens;
        }
      }

      const indices = [...pending.keys()].sort((a, b) => a - b);
      for (const index of indices) {
        const item = pending.get(index);
        if (!item || !item.name) continue;
        const call: ToolCall = { id: item.id, name: item.name, arguments: item.json || "{}" };
        yield { type: "tool_call", call };
      }

      if (inputTokens > 0 || outputTokens > 0 || cacheReadTokens !== undefined) {
        const usage: Usage = {};
        if (inputTokens > 0) usage.inputTokens = inputTokens;
        if (outputTokens > 0) usage.outputTokens = outputTokens;
        if (cacheReadTokens !== undefined) usage.cacheReadTokens = cacheReadTokens;
        yield { type: "usage", usage };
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
