import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AnthropicProvider, mapAnthropicMessages } from "../src/providers/anthropic.ts";
import {
  ConfigError,
  ProviderError,
  addCustomProvider,
  createProvider,
  customKeyEnvName,
  customProviderSecrets,
  isValidEnvVarName,
  listProviderChoices,
  loadCustomProviders,
  resolveProvider,
  resolveProviderSwitch,
} from "../src/providers/index.ts";
import {
  backoffDelayMs,
  MAX_RETRY_DELAY_MS,
  retryAfterMs,
  retryConfigFromEnv,
} from "../src/providers/http.ts";
import { mapOpenAIMessages, OpenAIProvider } from "../src/providers/openai.ts";
import type { ChatRequest, Message, StreamEvent, ToolSchema } from "../src/types.ts";
import { VERSION } from "../src/version.ts";

const tools: ToolSchema[] = [
  {
    name: "read",
    description: "read a file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
];

function req(messages: Message[]): ChatRequest {
  return { model: "mock-model", system: "system prompt", messages, tools };
}

function sseBody(events: string[]): Response {
  return new Response(events.map((line) => `data: ${line}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

function extractMessage(action: () => unknown): string {
  try {
    action();
    throw new Error("expected action to throw");
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function resolveProviderError(action: () => unknown): string {
  return extractMessage(action);
}

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()?.stop(true);
});

test("retryConfigFromEnv validates env values and applies defaults", () => {
  expect(retryConfigFromEnv({})).toEqual({
    headerTimeoutMs: 300_000,
    chunkTimeoutMs: 300_000,
    maxRetries: 2,
    retryDelayMs: 500,
  });
  expect(
    retryConfigFromEnv({
      KERN_TIMEOUT_MS: "5000",
      KERN_MAX_RETRIES: "4",
      KERN_RETRY_DELAY_MS: "25",
    }),
  ).toEqual({ headerTimeoutMs: 5000, chunkTimeoutMs: 5000, maxRetries: 4, retryDelayMs: 25 });
  expect(
    retryConfigFromEnv({
      KERN_TIMEOUT_MS: "5000",
      KERN_HEADER_TIMEOUT_MS: "150",
      KERN_CHUNK_TIMEOUT_MS: "250",
    }),
  ).toEqual({ headerTimeoutMs: 150, chunkTimeoutMs: 250, maxRetries: 2, retryDelayMs: 500 });
  expect(
    retryConfigFromEnv({
      KERN_TIMEOUT_MS: "nope",
      KERN_MAX_RETRIES: "99",
      KERN_RETRY_DELAY_MS: "-1",
    }),
  ).toEqual({ headerTimeoutMs: 300_000, chunkTimeoutMs: 300_000, maxRetries: 2, retryDelayMs: 500 });
  expect(retryConfigFromEnv({ KERN_MAX_RETRIES: "0", KERN_RETRY_DELAY_MS: "0" })).toEqual({
    headerTimeoutMs: 300_000,
    chunkTimeoutMs: 300_000,
    maxRetries: 0,
    retryDelayMs: 0,
  });
  expect(
    retryConfigFromEnv(
      { KERN_HEADER_TIMEOUT_MS: "1", KERN_CHUNK_TIMEOUT_MS: "2" },
      { headerTimeoutMs: 12, chunkTimeoutMs: 34, maxRetries: 1, retryDelayMs: 5 },
    ),
  ).toEqual({ headerTimeoutMs: 12, chunkTimeoutMs: 34, maxRetries: 1, retryDelayMs: 5 });
});

test("backoffDelayMs grows exponentially and caps at MAX_RETRY_DELAY_MS", () => {
  const config = { headerTimeoutMs: 5000, chunkTimeoutMs: 5000, maxRetries: 10, retryDelayMs: 500 };
  expect(backoffDelayMs(config, 0)).toBe(500);
  expect(backoffDelayMs(config, 1)).toBe(1000);
  expect(backoffDelayMs(config, 2)).toBe(2000);
  expect(backoffDelayMs(config, 6)).toBe(MAX_RETRY_DELAY_MS);
  expect(backoffDelayMs({ ...config, retryDelayMs: 60_000 }, 0)).toBe(MAX_RETRY_DELAY_MS);
  expect(backoffDelayMs({ ...config, retryDelayMs: 0 }, 5)).toBe(0);
});

test("retryAfterMs handles seconds, HTTP dates, caps and whitespace", () => {
  const response = (value: string) => new Response("busy", { status: 429, headers: { "retry-after": value } });
  expect(retryAfterMs(response("2"), 500)).toBe(2_000);
  expect(retryAfterMs(response(" 1.5 "), 500)).toBe(1_500);
  expect(retryAfterMs(response("999"), 500)).toBe(MAX_RETRY_DELAY_MS);
  expect(retryAfterMs(response("   "), 500)).toBe(500);
  expect(retryAfterMs(response("soon"), 500)).toBe(500);
  const now = Date.now();
  const dated = retryAfterMs(response(new Date(now + 5_000).toUTCString()), 500);
  expect(dated).toBeGreaterThanOrEqual(3_000);
  expect(dated).toBeLessThanOrEqual(MAX_RETRY_DELAY_MS);
  expect(retryAfterMs(response(new Date(now + 60_000).toUTCString()), 500)).toBe(MAX_RETRY_DELAY_MS);
  expect(retryAfterMs(response(new Date(now - 5_000).toUTCString()), 500)).toBe(0);
});

describe("OpenAI-compatible provider", () => {
  test("streams text, accumulates tool calls and reports usage", async () => {
    let seenAuth = "";
    let seenBody: Record<string, unknown> = {};
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        seenAuth = request.headers.get("authorization") ?? "";
        seenBody = (await request.json()) as Record<string, unknown>;
        return sseBody([
          JSON.stringify({ choices: [{ delta: { content: "Hel" } }] }),
          JSON.stringify({ choices: [{ delta: { content: "lo " } }] }),
          JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: '{"pa' } }] } }],
          }),
          JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] } }],
          }),
          JSON.stringify({ usage: { prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } } }),
          JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
          "[DONE]",
        ]);
      },
    });
    servers.push(server);

    const provider = new OpenAIProvider({ baseUrl: `http://127.0.0.1:${server.port}/v1/`, apiKey: "sk-key" });
    const events = await collect(provider.stream(req([{ role: "user", content: "hi" }])));

    expect(seenAuth).toBe("Bearer sk-key");
    expect(seenBody.model).toBe("mock-model");
    expect(seenBody.stream).toBe(true);
    expect(Array.isArray(seenBody.tools)).toBe(true);

    expect(events.filter((e) => e.type === "text").map((e) => (e.type === "text" ? e.text : ""))).toEqual(["Hel", "lo "]);
    const calls = events.filter((e) => e.type === "tool_call");
    expect(calls).toHaveLength(1);
    if (calls[0]?.type === "tool_call") {
      expect(calls[0].call).toMatchObject({ id: "call_1", name: "read", arguments: '{"path":"a.txt"}' });
    }
    const usage = events.find((e) => e.type === "usage");
    expect(usage?.type === "usage" ? usage.usage : undefined).toEqual({
      inputTokens: 12,
      outputTokens: 4,
      cacheReadTokens: 3,
    });
  });

  test("sends kern User-Agent and configured session header", async () => {
    let seenUserAgent = "";
    let seenSession = "";
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        seenUserAgent = request.headers.get("user-agent") ?? "";
        seenSession = request.headers.get("x-opencode-session") ?? "";
        return sseBody(["[DONE]"]);
      },
    });
    servers.push(server);
    const provider = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "oc_sk_test",
      sessionHeader: "x-opencode-session",
    });
    const request: ChatRequest = {
      ...req([{ role: "user", content: "hi" }]),
      sessionId: "ses_abc123",
    };
    expect(await collect(provider.stream(request))).toEqual([]);
    expect(seenUserAgent).toBe(`kern/${VERSION}`);
    expect(seenSession).toBe("ses_abc123");
  });

  test("retries transient HTTP failures and then streams successfully", async () => {
    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        attempts++;
        if (attempts < 3) return new Response("temporarily busy", { status: 503 });
        return sseBody([
          JSON.stringify({ choices: [{ delta: { content: "after retry" } }] }),
          "[DONE]",
        ]);
      },
    });
    servers.push(server);
    const provider = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "k",
      retry: { maxRetries: 2, retryDelayMs: 1, headerTimeoutMs: 2000, chunkTimeoutMs: 2000 },
    });
    const events = await collect(provider.stream(req([{ role: "user", content: "hi" }])));
    expect(attempts).toBe(3);
    expect(events.filter((e) => e.type === "text").map((e) => (e.type === "text" ? e.text : ""))).toEqual([
      "after retry",
    ]);
  });

  test("honors Retry-After and does not retry non-retryable 4xx responses", async () => {
    let attempts = 0;
    const rateLimited = Bun.serve({
      port: 0,
      fetch() {
        attempts++;
        if (attempts === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
        return sseBody([JSON.stringify({ choices: [{ delta: { content: "ok" } }] }), "[DONE]"]);
      },
    });
    servers.push(rateLimited);
    const provider = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${rateLimited.port}/v1`,
      apiKey: "k",
      retry: { maxRetries: 2, retryDelayMs: 1, headerTimeoutMs: 2000, chunkTimeoutMs: 2000 },
    });
    const events = await collect(provider.stream(req([{ role: "user", content: "hi" }])));
    expect(attempts).toBe(2);
    expect(events.some((e) => e.type === "text" && e.text === "ok")).toBe(true);

    let badAttempts = 0;
    const unauthorized = Bun.serve({
      port: 0,
      fetch() {
        badAttempts++;
        return new Response("bad key", { status: 401 });
      },
    });
    servers.push(unauthorized);
    const badProvider = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${unauthorized.port}/v1`,
      apiKey: "bad",
      retry: { maxRetries: 3, retryDelayMs: 1, headerTimeoutMs: 2000, chunkTimeoutMs: 2000 },
    });
    await expect(collect(badProvider.stream(req([{ role: "user", content: "hi" }])))).rejects.toThrow(ProviderError);
    expect(badAttempts).toBe(1);
  });

  test("times out stalled requests and maps abort without retrying", async () => {
    const slow = Bun.serve({
      port: 0,
      async fetch() {
        await Bun.sleep(200);
        return sseBody(["[DONE]"]);
      },
    });
    servers.push(slow);
    const timed = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${slow.port}/v1`,
      apiKey: "k",
      retry: { maxRetries: 0, retryDelayMs: 1, headerTimeoutMs: 25, chunkTimeoutMs: 2000 },
    });
    await expect(collect(timed.stream(req([{ role: "user", content: "hi" }])))).rejects.toThrow(
      "request timed out waiting for response headers after 25ms",
    );

    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        attempts++;
        return sseBody(["[DONE]"]);
      },
    });
    servers.push(server);
    const aborted = new AbortController();
    aborted.abort();
    const provider = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "k",
      retry: { maxRetries: 2, retryDelayMs: 1, headerTimeoutMs: 500, chunkTimeoutMs: 500 },
    });
    await expect(
      collect(provider.stream({ ...req([{ role: "user", content: "hi" }]), signal: aborted.signal })),
    ).rejects.toThrow("request aborted");
    expect(attempts).toBe(0);
  });

  test("reports retry attempts and rate-limit waits through onRetry", async () => {
    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        attempts++;
        if (attempts === 1) {
          return new Response("slow down", { status: 429, headers: { "retry-after": "0.05" } });
        }
        return sseBody([
          JSON.stringify({ choices: [{ delta: { content: "after wait" } }] }),
          "[DONE]",
        ]);
      },
    });
    servers.push(server);
    const notices: Array<{ attempt: number; maxRetries: number; delayMs: number; reason: string; status?: number }> = [];
    const provider = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "k",
      retry: { maxRetries: 1, retryDelayMs: 5, headerTimeoutMs: 2000, chunkTimeoutMs: 2000 },
    });
    const events = await collect(
      provider.stream({
        ...req([{ role: "user", content: "hi" }]),
        onRetry: (info) => notices.push(info),
      }),
    );
    expect(attempts).toBe(2);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ attempt: 1, maxRetries: 1, delayMs: 50, status: 429 });
    expect(notices[0]?.reason).toContain("429");
    expect(events.some((e) => e.type === "text" && e.text === "after wait")).toBe(true);
  });

  test("allows streams lasting longer than chunkTimeoutMs while chunks keep arriving", async () => {
    const encoder = new TextEncoder();
    const server = Bun.serve({
      port: 0,
      fetch() {
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            for (let i = 0; i < 4; i++) {
              if (i > 0) await Bun.sleep(30);
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: `c${i}` } }] })}\n\n`,
                ),
              );
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    servers.push(server);
    const provider = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "k",
      retry: { maxRetries: 0, retryDelayMs: 1, headerTimeoutMs: 2000, chunkTimeoutMs: 60 },
    });
    const started = Date.now();
    const events = await collect(provider.stream(req([{ role: "user", content: "hi" }])));
    expect(Date.now() - started).toBeGreaterThanOrEqual(75);
    expect(events.filter((e) => e.type === "text").map((e) => (e.type === "text" ? e.text : ""))).toEqual([
      "c0",
      "c1",
      "c2",
      "c3",
    ]);
  });

  test("maps streaming-body timeouts to ProviderError and does not retry after streaming starts", async () => {
    const encoder = new TextEncoder();
    let bodyAttempts = 0;
    const stalledBody = Bun.serve({
      port: 0,
      fetch() {
        bodyAttempts++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`,
              ),
            );
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    servers.push(stalledBody);
    const bodyTimed = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${stalledBody.port}/v1`,
      apiKey: "k",
      retry: { maxRetries: 2, retryDelayMs: 1, headerTimeoutMs: 2000, chunkTimeoutMs: 30 },
    });
    await expect(collect(bodyTimed.stream(req([{ role: "user", content: "hi" }])))).rejects.toThrow(
      "stream timed out after 30ms without data",
    );
    expect(bodyAttempts).toBe(1);

    let attempts = 0;
    const slowFirst = Bun.serve({
      port: 0,
      async fetch() {
        attempts++;
        if (attempts === 1) {
          await Bun.sleep(120);
          return sseBody(["[DONE]"]);
        }
        return sseBody([JSON.stringify({ choices: [{ delta: { content: "second try" } }] }), "[DONE]"]);
      },
    });
    servers.push(slowFirst);
    const retried = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${slowFirst.port}/v1`,
      apiKey: "k",
      retry: { maxRetries: 1, retryDelayMs: 1, headerTimeoutMs: 30, chunkTimeoutMs: 2000 },
    });
    const events = await collect(retried.stream(req([{ role: "user", content: "hi" }])));
    expect(attempts).toBe(2);
    expect(events.some((e) => e.type === "text" && e.text === "second try")).toBe(true);
  });

  test("aborting during retry backoff stops promptly without another request", async () => {
    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        attempts++;
        return new Response("busy", { status: 503 });
      },
    });
    servers.push(server);
    const provider = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "k",
      retry: { maxRetries: 3, retryDelayMs: 500, headerTimeoutMs: 2000, chunkTimeoutMs: 2000 },
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    await expect(
      collect(provider.stream({ ...req([{ role: "user", content: "hi" }]), signal: controller.signal })),
    ).rejects.toThrow("request aborted");
    expect(Date.now() - started).toBeLessThan(400);
    expect(attempts).toBe(1);
  });

  test("anthropic provider retries transient failures and forwards onRetry", async () => {
    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        attempts++;
        if (attempts === 1) return new Response("busy", { status: 502 });
        return sseBody([
          JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "anthropic retry ok" } }),
          JSON.stringify({ type: "message_delta", usage: { output_tokens: 3 } }),
        ]);
      },
    });
    servers.push(server);
    const provider = new AnthropicProvider({
      baseUrl: `http://127.0.0.1:${server.port}`,
      apiKey: "ak",
      retry: { maxRetries: 1, retryDelayMs: 1, headerTimeoutMs: 2000, chunkTimeoutMs: 2000 },
    });
    const notices: Array<{ status?: number; delayMs: number }> = [];
    const events = await collect(
      provider.stream({
        ...req([{ role: "user", content: "hi" }]),
        onRetry: (info) => notices.push(info),
      }),
    );
    expect(attempts).toBe(2);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ status: 502, delayMs: 1 });
    expect(events.some((e) => e.type === "text" && e.text === "anthropic retry ok")).toBe(true);
  });

  test("retries 429 after a whitespace Retry-After falls back to backoff", async () => {
    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        attempts++;
        if (attempts === 1) {
          return new Response("slow down", { status: 429, headers: { "retry-after": "   " } });
        }
        return sseBody([JSON.stringify({ choices: [{ delta: { content: "ok" } }] }), "[DONE]"]);
      },
    });
    servers.push(server);
    const provider = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "k",
      retry: { maxRetries: 1, retryDelayMs: 1, headerTimeoutMs: 2000, chunkTimeoutMs: 2000 },
    });
    const notices: Array<{ delayMs: number; status?: number }> = [];
    const events = await collect(
      provider.stream({
        ...req([{ role: "user", content: "hi" }]),
        onRetry: (info) => notices.push(info),
      }),
    );
    expect(attempts).toBe(2);
    expect(notices[0]).toMatchObject({ status: 429, delayMs: 1 });
    expect(events.some((e) => e.type === "text" && e.text === "ok")).toBe(true);
  });

  test("throws a readable ProviderError on HTTP errors", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("bad key", { status: 401 }),
    });
    servers.push(server);
    const provider = new OpenAIProvider({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "bad" });
    await expect(collect(provider.stream(req([{ role: "user", content: "hi" }])))).rejects.toThrow(ProviderError);
  });

  test("throws on stream error payloads", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => sseBody([JSON.stringify({ error: { message: "quota exceeded" } })]),
    });
    servers.push(server);
    const provider = new OpenAIProvider({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "k" });
    await expect(collect(provider.stream(req([{ role: "user", content: "hi" }])))).rejects.toThrow(
      "quota exceeded",
    );
  });

  test("redacts echoed API keys from HTTP and stream errors", async () => {
    const secret = "sk-echoed-openai-secret";
    let mode: "http" | "stream" = "http";
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
          return new Response("not found", { status: 404 });
        }
        if (mode === "http") {
          return new Response(`{"error":{"message":"bad key ${secret}"}}`, { status: 401 });
        }
        return sseBody([JSON.stringify({ error: { message: `stream key ${secret}` } })]);
      },
    });
    servers.push(server);
    const provider = new OpenAIProvider({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: secret,
      retry: { maxRetries: 0 },
    });
    try {
      await collect(provider.stream(req([{ role: "user", content: "hi" }])));
      throw new Error("expected http error");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain("[REDACTED]");
      expect(message).not.toContain(secret);
    }
    mode = "stream";
    try {
      await collect(provider.stream(req([{ role: "user", content: "hi" }])));
      throw new Error("expected stream error");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain("[REDACTED]");
      expect(message).not.toContain(secret);
    }
  });

  test("ignores malformed SSE chunks and yields no events", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => sseBody(["not json", "{}"]),
    });
    servers.push(server);
    const provider = new OpenAIProvider({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "k" });
    expect(await collect(provider.stream(req([{ role: "user", content: "hi" }])))).toEqual([]);
  });

  test("maps assistant tool calls and tool results", () => {
    const mapped = mapOpenAIMessages("sys", [
      { role: "user", content: "u" },
      {
        role: "assistant",
        content: "calling",
        toolCalls: [{ id: "c1", name: "read", arguments: '{"path":"x"}' }],
      },
      { role: "tool", toolCallId: "c1", toolName: "read", content: "1| hello" },
    ]) as Record<string, unknown>[];
    expect(mapped[0]).toEqual({ role: "system", content: "sys" });
    expect(mapped[1]).toEqual({ role: "user", content: "u" });
    expect(mapped[2]).toMatchObject({
      role: "assistant",
      content: "calling",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"x"}' } }],
    });
    expect(mapped[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "1| hello" });
  });
});

describe("Anthropic provider", () => {
  test("streams text, tool_use input JSON and usage", async () => {
    let seenKey = "";
    let seenBody: Record<string, unknown> = {};
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        seenKey = request.headers.get("x-api-key") ?? "";
        seenBody = (await request.json()) as Record<string, unknown>;
        return sseBody([
          JSON.stringify({
            type: "message_start",
            message: { usage: { input_tokens: 10, cache_read_input_tokens: 3 } },
          }),
          JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
          JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi " } }),
          JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "there" } }),
          JSON.stringify({
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_1", name: "write" },
          }),
          JSON.stringify({
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: '{"path":"x.txt","content":' },
          }),
          JSON.stringify({
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: '"ok"}' },
          }),
          JSON.stringify({ type: "message_delta", usage: { output_tokens: 5 } }),
          JSON.stringify({ type: "message_stop" }),
        ]);
      },
    });
    servers.push(server);

    const provider = new AnthropicProvider({ baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "ak" });
    const events = await collect(provider.stream(req([{ role: "user", content: "hi" }])));

    expect(seenKey).toBe("ak");
    expect(seenBody.system).toBe("system prompt");
    expect(JSON.stringify(seenBody.tools)).toContain("input_schema");
    expect(events.filter((e) => e.type === "text").map((e) => (e.type === "text" ? e.text : ""))).toEqual(["Hi ", "there"]);
    const call = events.find((e) => e.type === "tool_call");
    expect(call?.type === "tool_call" ? call.call : undefined).toEqual({
      id: "toolu_1",
      name: "write",
      arguments: '{"path":"x.txt","content":"ok"}',
    });
    const usage = events.find((e) => e.type === "usage");
    expect(usage?.type === "usage" ? usage.usage : undefined).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 3,
    });
  });

  test("maps consecutive tool results into one user turn", () => {
    const mapped = mapAnthropicMessages([
      { role: "user", content: "do" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "a", name: "read", arguments: '{"path":"x"}' },
          { id: "b", name: "read", arguments: '{"path":"y"}' },
        ],
      },
      { role: "tool", toolCallId: "a", content: "first", isError: false },
      { role: "tool", toolCallId: "b", content: "boom", isError: true },
    ]);
    expect(mapped[0]).toEqual({ role: "user", content: [{ type: "text", text: "do" }] });
    expect(mapped[1]).toEqual({
      role: "assistant",
      content: [
        { type: "tool_use", id: "a", name: "read", input: { path: "x" } },
        { type: "tool_use", id: "b", name: "read", input: { path: "y" } },
      ],
    });
    expect(mapped[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "a", content: "first" },
        { type: "tool_result", tool_use_id: "b", content: "boom", is_error: true },
      ],
    });
  });

  test("throws on stream error events", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => sseBody([JSON.stringify({ type: "error", error: { message: "bad things" } })]),
    });
    servers.push(server);
    const provider = new AnthropicProvider({ baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "ak" });
    await expect(collect(provider.stream(req([{ role: "user", content: "hi" }])))).rejects.toThrow("bad things");
  });

  test("redacts echoed API keys from HTTP and stream errors", async () => {
    const secret = "ak-echoed-anthropic-secret";
    let mode: "http" | "stream" = "http";
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (!new URL(request.url).pathname.endsWith("/v1/messages")) {
          return new Response("not found", { status: 404 });
        }
        if (mode === "http") {
          return new Response(`{"error":{"message":"bad key ${secret}"}}`, { status: 401 });
        }
        return sseBody([JSON.stringify({ type: "error", error: { message: `stream key ${secret}` } })]);
      },
    });
    servers.push(server);
    const provider = new AnthropicProvider({
      baseUrl: `http://127.0.0.1:${server.port}`,
      apiKey: secret,
      retry: { maxRetries: 0 },
    });
    try {
      await collect(provider.stream(req([{ role: "user", content: "hi" }])));
      throw new Error("expected http error");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain("[REDACTED]");
      expect(message).not.toContain(secret);
    }
    mode = "stream";
    try {
      await collect(provider.stream(req([{ role: "user", content: "hi" }])));
      throw new Error("expected stream error");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain("[REDACTED]");
      expect(message).not.toContain(secret);
    }
  });
});

describe("effort mapping", () => {
  test("OpenAI-compatible sends reasoning_effort only when effort is enabled and set", async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        bodies.push((await request.json()) as Record<string, unknown>);
        return sseBody(["[DONE]"]);
      },
    });
    servers.push(server);
    const baseUrl = `http://127.0.0.1:${server.port}/v1`;
    const provider = new OpenAIProvider({ baseUrl, apiKey: "k" });
    await collect(provider.stream({ ...req([{ role: "user", content: "hi" }]), effort: "high" }));
    await collect(provider.stream(req([{ role: "user", content: "hi" }])));
    const disabled = new OpenAIProvider({ baseUrl, apiKey: "k", effortEnabled: false });
    await collect(disabled.stream({ ...req([{ role: "user", content: "hi" }]), effort: "low" }));
    expect(bodies[0]?.reasoning_effort).toBe("high");
    expect(bodies[1]).not.toHaveProperty("reasoning_effort");
    expect(bodies[2]).not.toHaveProperty("reasoning_effort");
  });

  test("Anthropic sends output_config.effort only when effort is enabled and set", async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        bodies.push((await request.json()) as Record<string, unknown>);
        return sseBody([
          JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
        ]);
      },
    });
    servers.push(server);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const provider = new AnthropicProvider({ baseUrl, apiKey: "ak" });
    await collect(provider.stream({ ...req([{ role: "user", content: "hi" }]), effort: "medium" }));
    await collect(provider.stream(req([{ role: "user", content: "hi" }])));
    const disabled = new AnthropicProvider({ baseUrl, apiKey: "ak", effortEnabled: false });
    await collect(disabled.stream({ ...req([{ role: "user", content: "hi" }]), effort: "high" }));
    expect(bodies[0]?.output_config).toEqual({ effort: "medium" });
    expect(bodies[1]).not.toHaveProperty("output_config");
    expect(bodies[2]).not.toHaveProperty("output_config");
  });
});

describe("custom providers", () => {
  test("loads and validates providers.json definitions", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-providers-"));
    try {
      const empty = loadCustomProviders(dir);
      expect(Object.keys(empty)).toEqual([]);
      expect(Object.getPrototypeOf(empty)).toBeNull();
      await fs.writeFile(
        path.join(dir, "providers.json"),
        JSON.stringify({
          acme: {
            baseUrl: "https://api.acme.test/v1/",
            apiKeyEnv: "ACME_KEY",
            defaultModel: "acme-1",
          },
          local: {
            protocol: "anthropic",
            baseUrl: "http://localhost:9999",
            defaultModel: "claude-local",
            effort: "none",
            sessionHeader: "x-session",
          },
        }),
      );
      const custom = loadCustomProviders(dir);
      expect(Object.keys(custom)).toEqual(["acme", "local"]);
      expect(custom.acme).toEqual({
        protocol: "openai",
        baseUrl: "https://api.acme.test/v1/",
        apiKeyEnv: "ACME_KEY",
        defaultModel: "acme-1",
      });
      expect(custom.local).toEqual({
        protocol: "anthropic",
        baseUrl: "http://localhost:9999",
        defaultModel: "claude-local",
        effort: "none",
        sessionHeader: "x-session",
      });

      const file = path.join(dir, "providers.json");
      await fs.writeFile(file, "{broken");
      expect(() => loadCustomProviders(dir)).toThrow("invalid JSON");
      await fs.writeFile(file, JSON.stringify({ openai: { baseUrl: "https://x" } }));
      expect(() => loadCustomProviders(dir)).toThrow("built-in provider name");
      await fs.writeFile(file, JSON.stringify({ bad: { baseUrl: "" } }));
      expect(() => loadCustomProviders(dir)).toThrow("baseUrl");
      await fs.writeFile(file, JSON.stringify({ bad: { baseUrl: "https://x", protocol: "grpc" } }));
      expect(() => loadCustomProviders(dir)).toThrow("protocol");
      await fs.writeFile(file, JSON.stringify({ bad: { baseUrl: "https://x", effort: "anthropic" } }));
      expect(() => loadCustomProviders(dir)).toThrow("match protocol");
      await fs.writeFile(file, JSON.stringify({ bad: { baseUrl: "https://x", protocol: null } }));
      expect(() => loadCustomProviders(dir)).toThrow("protocol");
      for (const badUrl of [
        "https://",
        "https://host with space/v1",
        "https://user:super-secret-pass@host/v1",
      ]) {
        await fs.writeFile(file, JSON.stringify({ bad: { baseUrl: badUrl } }));
        try {
          loadCustomProviders(dir);
          throw new Error("expected failure");
        } catch (error) {
          expect(error).toBeInstanceOf(ConfigError);
          const message = String((error as Error).message);
          expect(message).toContain("baseUrl");
          expect(message).not.toContain("super-secret-pass");
          if (badUrl.includes("user:")) expect(message).toContain("apiKeyEnv");
        }
      }
      await fs.writeFile(
        file,
        JSON.stringify({ bad: { baseUrl: "https://x", apiKey: "sk-never-store-this" } }),
      );
      try {
        loadCustomProviders(dir);
        throw new Error("expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect(String((error as Error).message)).toContain("unknown field");
        expect(String((error as Error).message)).toContain("apiKeyEnv");
        expect(String((error as Error).message)).not.toContain("sk-never-store-this");
      }
      await fs.writeFile(file, JSON.stringify({ bad: { baseUrl: "https://x", apiKeyEnv: "__proto__" } }));
      expect(() => loadCustomProviders(dir)).toThrow("apiKeyEnv must be a valid env variable name");
      await fs.writeFile(file, JSON.stringify({ bad: { baseUrl: "https://x", apiKeyEnv: "1BAD" } }));
      expect(() => loadCustomProviders(dir)).toThrow("apiKeyEnv must be a valid env variable name");
      await fs.writeFile(file, JSON.stringify({ bad: { baseUrl: "https://x", sessionHeader: "bad header" } }));
      expect(() => loadCustomProviders(dir)).toThrow("sessionHeader must be a valid HTTP header name");
      await fs.writeFile(file, JSON.stringify({ bad: { baseUrl: "https://x", defaultModel: "bad\nmodel" } }));
      expect(() => loadCustomProviders(dir)).toThrow("control characters");
      await fs.writeFile(file, JSON.stringify({ bad: { baseUrl: "https://x", defaultModel: "x".repeat(300) } }));
      expect(() => loadCustomProviders(dir)).toThrow("too long");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("resolves custom providers with key env, derived key, keyless and effort overrides", () => {
    const customProviders = {
      acme: {
        protocol: "openai" as const,
        baseUrl: "https://api.acme.test/v1",
        apiKeyEnv: "ACME_KEY",
        defaultModel: "acme-1",
      },
      "local-llm": {
        baseUrl: "http://localhost:1234/v1",
        defaultModel: "local-model",
      },
      "local-anth": {
        protocol: "anthropic" as const,
        baseUrl: "https://anthropic.local",
        apiKeyEnv: "ANTH_KEY",
        defaultModel: "claude-local",
        effort: "none" as const,
        sessionHeader: "x-session",
      },
    };
    expect(customKeyEnvName("my-api.v2")).toBe("MY_API_V2_API_KEY");
    expect(customKeyEnvName("my-api")).toBe("MY_API_KEY");
    expect(customKeyEnvName("acme")).toBe("ACME_API_KEY");
    expect(resolveProvider({ provider: "acme", env: { ACME_KEY: "ak" }, customProviders })).toMatchObject({
      name: "acme",
      protocol: "openai",
      baseUrl: "https://api.acme.test/v1",
      apiKey: "ak",
      model: "acme-1",
      effortFormat: "openai",
    });
    expect(() => resolveProvider({ provider: "acme", env: {}, customProviders })).toThrow("ACME_KEY");
    expect(
      resolveProvider({ provider: "acme", env: { ACME_KEY: "ak", KERN_MODEL: "override" }, customProviders }).model,
    ).toBe("override");
    expect(resolveProvider({ provider: "local-llm", env: {}, customProviders })).toMatchObject({
      apiKey: "",
      effortFormat: "openai",
    });
    expect(
      resolveProvider({
        provider: "local-llm",
        env: { LOCAL_LLM_API_KEY: "derived-key" },
        customProviders,
      }).apiKey,
    ).toBe("derived-key");
    expect(
      resolveProvider({ provider: "local-anth", env: { ANTH_KEY: "x" }, customProviders }),
    ).toMatchObject({
      protocol: "anthropic",
      effortFormat: "none",
      sessionHeader: "x-session",
    });
    expect(() =>
      resolveProvider({
        provider: "nodesc",
        env: {},
        customProviders: { nodesc: { baseUrl: "https://x.test" } },
      }),
    ).toThrow("no model selected");
    expect(extractMessage(() => resolveProvider({ provider: "missing", env: {}, customProviders }))).toContain(
      "unknown provider",
    );
    const badOverride = resolveProviderError(() =>
      resolveProvider({
        provider: "openai",
        baseUrl: "https://user:override-secret@host/v1",
        env: { OPENAI_API_KEY: "k" },
      }),
    );
    expect(badOverride).toContain("credentials");
    expect(badOverride).not.toContain("override-secret");
  });

  test("lists built-in and custom provider availability", () => {
    const customProviders = {
      acme: {
        baseUrl: "https://api.acme.test/v1",
        apiKeyEnv: "ACME_KEY",
        defaultModel: "acme-1",
      },
      local: {
        baseUrl: "http://localhost:1234/v1",
        defaultModel: "local-model",
      },
    };
    const choices = listProviderChoices({
      env: { OPENAI_API_KEY: "sk", ACME_KEY: "ak" },
      customProviders,
    });
    const byName = Object.fromEntries(choices.map((choice) => [choice.name, choice]));
    expect(byName.openai).toMatchObject({ available: true, custom: false });
    expect(byName.anthropic).toMatchObject({ available: false, custom: false });
    expect(byName.ollama).toMatchObject({ available: true, custom: false });
    expect(byName.acme).toMatchObject({
      available: true,
      custom: true,
      defaultModel: "acme-1",
      protocol: "openai",
    });
    expect(byName.local).toMatchObject({ available: true, custom: true });
  });

  test("addCustomProvider writes, merges and preserves existing definitions", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-providers-add-"));
    try {
      const saved = addCustomProvider(dir, "acme", {
        protocol: "openai",
        baseUrl: "https://api.acme.test/v1",
        apiKeyEnv: "ACME_KEY",
        defaultModel: "acme-1",
      });
      expect(saved).toEqual({
        protocol: "openai",
        baseUrl: "https://api.acme.test/v1",
        apiKeyEnv: "ACME_KEY",
        defaultModel: "acme-1",
      });
      const file = path.join(dir, "providers.json");
      if (process.platform !== "win32") {
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      }
      expect(loadCustomProviders(dir).acme).toEqual(saved);

      addCustomProvider(dir, "local", {
        baseUrl: "http://localhost:1234/v1",
        defaultModel: "local-model",
        effort: "none",
      });
      const merged = loadCustomProviders(dir);
      expect(Object.keys(merged).sort()).toEqual(["acme", "local"]);
      expect(merged.local).toMatchObject({
        protocol: "openai",
        baseUrl: "http://localhost:1234/v1",
        defaultModel: "local-model",
        effort: "none",
      });

      expect(() =>
        addCustomProvider(dir, "acme", { baseUrl: "https://other.test", defaultModel: "x" }),
      ).toThrow("already exists");
      expect(Object.keys(loadCustomProviders(dir)).sort()).toEqual(["acme", "local"]);
      expect(() => addCustomProvider(dir, "bad name", { baseUrl: "https://x" })).toThrow(
        "invalid provider name",
      );
      expect(() => addCustomProvider(dir, "openai", { baseUrl: "https://x" })).toThrow(
        "built-in provider name",
      );
      expect(() => addCustomProvider(dir, "newp", { baseUrl: "https://x", apiKey: "nope" })).toThrow(
        "unknown field",
      );
      expect(() => addCustomProvider(dir, "add", { baseUrl: "https://x" })).toThrow("reserved");
      expect(() => addCustomProvider(dir, "badurl", { baseUrl: "https://" })).toThrow("baseUrl");
      expect(() =>
        addCustomProvider(dir, "creds", { baseUrl: "https://user:top-secret@host/v1" }),
      ).toThrow("credentials");
      const inherited = Object.create({ baseUrl: "https://evil.test/v1", defaultModel: "evil" });
      expect(() => addCustomProvider(dir, "inherited", inherited)).toThrow("baseUrl");

      const original = await fs.readFile(file, "utf8");
      if (process.platform !== "win32") {
        await fs.chmod(dir, 0o500);
        try {
          expect(() => addCustomProvider(dir, "blocked", { baseUrl: "https://blocked.test" })).toThrow(
            "could not write providers file",
          );
        } finally {
          await fs.chmod(dir, 0o700);
        }
        expect(await fs.readFile(file, "utf8")).toBe(original);
        expect((await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      }

      await fs.writeFile(file, "{broken");
      expect(() => addCustomProvider(dir, "newp", { baseUrl: "https://x" })).toThrow("invalid JSON");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("handles prototype-like provider names safely and collects custom secrets", async () => {
    for (const name of ["toString", "__proto__", "constructor"]) {
      expect(() => resolveProvider({ provider: name, env: { OPENAI_API_KEY: "k" } })).toThrow(ConfigError);
      expect(() => resolveProvider({ provider: name, env: { OPENAI_API_KEY: "k" } })).toThrow("unknown provider");
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-providers-proto-"));
    try {
      await fs.writeFile(
        path.join(dir, "providers.json"),
        JSON.stringify({ toString: { baseUrl: "https://x.test/v1", defaultModel: "m" } }),
      );
      const custom = loadCustomProviders(dir);
      expect(resolveProvider({ provider: "toString", env: {}, customProviders: custom })).toMatchObject({
        name: "toString",
        baseUrl: "https://x.test/v1",
        model: "m",
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
    const customDefs = {
      acme: { baseUrl: "https://acme.test/v1", apiKeyEnv: "ACME_KEY" },
      local: { baseUrl: "http://localhost:1234/v1" },
    };
    expect(
      customProviderSecrets(customDefs, {
        ACME_KEY: "  secret-a  ",
        LOCAL_API_KEY: "secret-b",
        UNRELATED: "keep",
      }),
    ).toEqual(["secret-a", "secret-b"]);
    expect(customProviderSecrets(customDefs, { ACME_KEY: "   " })).toEqual([]);
  });

  test("tracks base-url availability for custom preset and preserves switches", () => {
    const noBase = listProviderChoices({ env: {}, customProviders: {} });
    expect(noBase.find((choice) => choice.name === "custom")?.available).toBe(false);
    expect(
      listProviderChoices({ env: { KERN_BASE_URL: "http://local/v1" }, customProviders: {} }).find(
        (choice) => choice.name === "custom",
      )?.available,
    ).toBe(true);
    expect(
      listProviderChoices({ env: {}, customProviders: {}, baseUrl: "http://override/v1" }).find(
        (choice) => choice.name === "custom",
      )?.available,
    ).toBe(true);
    expect(
      resolveProviderSwitch({
        name: "custom",
        model: "m",
        baseUrl: "http://override/v1",
        env: { KERN_API_KEY: "k" },
        customProviders: {},
      }),
    ).toMatchObject({ name: "custom", baseUrl: "http://override/v1", model: "m" });
    expect(
      resolveProviderSwitch({
        name: "opencode-go",
        baseUrl: "http://mock/v1",
        env: { OPENCODE_API_KEY: "oc" },
        customProviders: {},
      }),
    ).toMatchObject({ name: "opencode-go", baseUrl: "http://mock/v1", model: "deepseek-v4.1-flash" });
  });

  test("custom Anthropic providers send configured sessionHeader", async () => {
    let seenHeader = "";
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        seenHeader = request.headers.get("x-custom-session") ?? "";
        return sseBody([
          JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
        ]);
      },
    });
    servers.push(server);
    const resolved = resolveProvider({
      provider: "local-anth",
      env: { ANTH_KEY: "ak" },
      customProviders: {
        "local-anth": {
          protocol: "anthropic",
          baseUrl: `http://127.0.0.1:${server.port}`,
          apiKeyEnv: "ANTH_KEY",
          defaultModel: "claude-local",
          sessionHeader: "x-custom-session",
        },
      },
    });
    const provider = createProvider(resolved);
    await collect(provider.stream({ ...req([{ role: "user", content: "hi" }]), sessionId: "ses_custom" }));
    expect(seenHeader).toBe("ses_custom");
  });
});

describe("resolveProvider", () => {
  test("auto-detects the first configured provider key", () => {
    expect(resolveProvider({ env: { OPENROUTER_API_KEY: "or-key" } })).toMatchObject({
      name: "openrouter",
      apiKey: "or-key",
      protocol: "openai",
    });
    expect(resolveProvider({ env: { OPENAI_API_KEY: "sk", ANTHROPIC_API_KEY: "ak" } }).name).toBe("openai");
  });

  test("trimmed built-in keys and whitespace-only keys are handled consistently", () => {
    expect(resolveProvider({ provider: "openai", env: { OPENAI_API_KEY: "  sk-trim  " } }).apiKey).toBe("sk-trim");
    expect(() => resolveProvider({ provider: "openai", env: { OPENAI_API_KEY: "   " } })).toThrow("OPENAI_API_KEY");
  });

  test("supports anthropic, custom, keyless local and env model override", () => {
    expect(
      resolveProvider({ provider: "anthropic", env: { ANTHROPIC_API_KEY: "ak" }, model: "claude-x" }),
    ).toMatchObject({ name: "anthropic", protocol: "anthropic", model: "claude-x" });
    expect(
      resolveProvider({
        provider: "custom",
        baseUrl: "http://localhost:9999/v1",
        model: "my-model",
        env: { KERN_API_KEY: "kern-key" },
      }),
    ).toMatchObject({ name: "custom", baseUrl: "http://localhost:9999/v1", apiKey: "kern-key", model: "my-model" });
    expect(resolveProvider({ provider: "ollama", env: {} })).toMatchObject({ name: "ollama", apiKey: "" });
    expect(resolveProvider({ provider: "openai", env: { OPENAI_API_KEY: "sk", KERN_MODEL: "env-model" } }).model).toBe(
      "env-model",
    );
  });

  test("errors clearly for missing provider/key/model", () => {
    expect(() => resolveProvider({ env: {} })).toThrow(ConfigError);
    expect(() => resolveProvider({ provider: "openai", env: {} })).toThrow("OPENAI_API_KEY");
    expect(() => resolveProvider({ provider: "nope", env: { OPENAI_API_KEY: "k" } })).toThrow("unknown provider");
    expect(() => resolveProvider({ provider: "custom", env: {} })).toThrow("--base-url");
  });

  test("resolves opencode-go preset, key fallback, auto-detect and session header", () => {
    const go = resolveProvider({ provider: "opencode-go", env: { OPENCODE_API_KEY: "oc_sk_main" } });
    expect(go).toMatchObject({
      name: "opencode-go",
      protocol: "openai",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      apiKey: "oc_sk_main",
      model: "deepseek-v4.1-flash",
      sessionHeader: "x-opencode-session",
    });
    expect(resolveProvider({ provider: "opencode-go", env: { OPENCODE_GO_API_KEY: "oc_sk_alt" } }).apiKey).toBe(
      "oc_sk_alt",
    );
    expect(
      resolveProvider({ provider: "opencode-go", env: { OPENCODE_API_KEY: "oc_sk_main", OPENCODE_GO_API_KEY: "oc_sk_alt" } })
        .apiKey,
    ).toBe("oc_sk_main");
    expect(resolveProvider({ env: { OPENCODE_API_KEY: "oc_sk_main" } }).name).toBe("opencode-go");
    expect(resolveProvider({ env: { OPENCODE_GO_API_KEY: "oc_sk_alt" } }).name).toBe("opencode-go");
    expect(() => resolveProvider({ provider: "opencode-go", env: {} })).toThrow("OPENCODE_API_KEY");
  });
});

describe("provider catalog for quick connect", () => {
  test("ships many ready presets with key env metadata and valid endpoints", () => {
    const choices = listProviderChoices({ env: {}, customProviders: {} });
    const byName = Object.fromEntries(choices.map((choice) => [choice.name, choice]));
    for (const name of [
      "moonshot",
      "zai",
      "minimax",
      "together",
      "fireworks",
      "cerebras",
      "perplexity",
      "dashscope",
    ]) {
      const choice = byName[name];
      expect(choice).toBeDefined();
      if (!choice) continue;
      expect(choice.available).toBe(false);
      expect(choice.keyless).toBe(false);
      expect(choice.apiKeyEnv).toBeTruthy();
      const resolved = resolveProvider({ provider: name, env: { [choice.apiKeyEnv!]: "k" } });
      expect(resolved.name).toBe(name);
      expect(resolved.apiKey).toBe("k");
      expect(resolved.model).toBe(choice.defaultModel);
      expect(() => new URL(resolved.baseUrl)).not.toThrow();
    }
    expect(byName.openai?.apiKeyEnv).toBe("OPENAI_API_KEY");
    expect(byName.anthropic?.apiKeyEnv).toBe("ANTHROPIC_API_KEY");
    expect(byName.ollama).toMatchObject({ available: true, keyless: true });
    expect(byName.ollama?.apiKeyEnv).toBeUndefined();
    expect(byName.custom).toMatchObject({ available: false, needsBaseUrl: true });
  });

  test("exposes custom provider key env for session-only entry", () => {
    const choices = listProviderChoices({
      env: {},
      customProviders: {
        acme: { baseUrl: "https://api.acme.test/v1", apiKeyEnv: "ACME_KEY", defaultModel: "acme-1" },
        local: { baseUrl: "http://localhost:1234/v1", defaultModel: "local-1" },
      },
    });
    const byName = Object.fromEntries(choices.map((choice) => [choice.name, choice]));
    expect(byName.acme).toMatchObject({
      available: false,
      apiKeyEnv: "ACME_KEY",
      keyless: false,
    });
    expect(byName.local).toMatchObject({
      available: true,
      apiKeyEnv: "LOCAL_API_KEY",
      keyless: true,
    });
  });

  test("validates environment variable names safely", () => {
    for (const good of ["OPENAI_API_KEY", "_X", "A1_B"]) expect(isValidEnvVarName(good)).toBe(true);
    for (const bad of ["", "1BAD", "has-dash", "__proto__", "constructor", "prototype"]) {
      expect(isValidEnvVarName(bad)).toBe(false);
    }
  });
});
