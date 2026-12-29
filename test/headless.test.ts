import { expect, test } from "bun:test";
import type { Agent, AgentEvent } from "../src/agent/loop.ts";
import { runHeadless } from "../src/terminal/headless.ts";
import { createStyle } from "../src/terminal/style.ts";

const plain = createStyle(false);

function makeAgent(
  run: () => AsyncIterable<AgentEvent>,
  onSetRetry?: (handler: (info: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    reason: string;
  }) => void) => void,
): Agent {
  return {
    setOnRetry: (handler: (info: {
      attempt: number;
      maxRetries: number;
      delayMs: number;
      reason: string;
    }) => void) => onSetRetry?.(handler),
    run: () => run(),
  } as unknown as Agent;
}

test("runHeadless --json reports thrown errors and sanitized retry reasons", async () => {
  let out = "";
  let err = "";
  let onRetry: ((info: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    reason: string;
  }) => void) | undefined;
  const agent = makeAgent(
    async function* () {
      onRetry?.({ attempt: 1, maxRetries: 2, delayMs: 5, reason: "rate \x1b[31m\nlimit" });
      yield {
        type: "tool",
        display: { name: "read", target: "a.txt", ok: true, durationMs: 1 },
      };
      throw new Error("boom \x1b[31mwith control");
    },
    (handler) => {
      onRetry = handler;
    },
  );
  const code = await runHeadless({
    agent,
    prompt: "hi",
    toolStyle: plain,
    out: { write: (text) => (out += text) },
    err: { write: (text) => (err += text) },
    json: true,
  });
  expect(code).toBe(1);
  expect(err).toBe("");
  const payload = JSON.parse(out.trim()) as {
    ok: boolean;
    exitCode: number;
    text: string;
    steps: number;
    tools: number;
    toolEvents: Array<{ name: string; target?: string; ok?: boolean; durationMs?: number }>;
    errors: string[];
    retries: Array<{ reason: string }>;
  };
  expect(payload).toMatchObject({
    ok: false,
    exitCode: 1,
    text: "",
    steps: 0,
    tools: 1,
    errors: ["boom with control"],
  });
  expect(payload.toolEvents).toEqual([
    { name: "read", target: "a.txt", ok: true, durationMs: 1 },
  ]);
  expect(payload.retries[0]?.reason).toBe("rate limit");
});

test("runHeadless --json reports error events and text mode prints errors to stderr", async () => {
  const agent = makeAgent(async function* () {
    yield { type: "error", message: "interrupted \x1b[2Jbad" };
  });
  let out = "";
  let err = "";
  const code = await runHeadless({
    agent,
    prompt: "hi",
    toolStyle: plain,
    out: { write: (text) => (out += text) },
    err: { write: (text) => (err += text) },
    json: true,
  });
  expect(code).toBe(1);
  expect(err).toBe("");
  expect(JSON.parse(out.trim())).toMatchObject({
    ok: false,
    exitCode: 1,
    errors: ["interrupted bad"],
  });

  let textOut = "";
  let textErr = "";
  const textAgent = makeAgent(async function* () {
    yield { type: "error", message: "failed \x1b[31mbad" };
  });
  const textCode = await runHeadless({
    agent: textAgent,
    prompt: "hi",
    toolStyle: plain,
    out: { write: (text) => (textOut += text) },
    err: { write: (text) => (textErr += text) },
  });
  expect(textCode).toBe(1);
  expect(textOut).toBe("");
  expect(textErr).toContain("failed bad");
});

test("runHeadless text mode sanitizes retry reasons on stderr", async () => {
  let onRetry: ((info: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    reason: string;
  }) => void) | undefined;
  const agent = makeAgent(
    async function* () {
      onRetry?.({
        attempt: 1,
        maxRetries: 1,
        delayMs: 1,
        reason: "rate \x1b[31m\nlimit",
      });
      yield {
        type: "turn_end",
        durationMs: 1,
        tools: 0,
        usage: {},
        steps: 1,
        text: "ok",
      };
    },
    (handler) => {
      onRetry = handler;
    },
  );
  let out = "";
  let err = "";
  const code = await runHeadless({
    agent,
    prompt: "hi",
    toolStyle: plain,
    out: { write: (text) => (out += text) },
    err: { write: (text) => (err += text) },
  });
  expect(code).toBe(0);
  expect(out).toBe("ok\n");
  expect(err).toBe("retry 1/1 in 1ms (rate limit)\n");
  expect(err).not.toContain("\x1b");
});

test("runHeadless collapses multiline fallback reasons into one warning line", async () => {
  let out = "";
  let err = "";
  const agent = makeAgent(async function* () {
    yield {
      type: "fallback",
      name: "backup",
      model: "b",
      reason: "HTTP 500\nbad \x1b[31mline",
    };
    yield { type: "text", text: "recovered" };
    yield {
      type: "turn_end",
      durationMs: 1,
      tools: 0,
      usage: {},
      steps: 1,
      text: "recovered",
    };
  });
  const code = await runHeadless({
    agent,
    prompt: "hi",
    toolStyle: plain,
    out: { write: (text) => (out += text) },
    err: { write: (text) => (err += text) },
  });
  expect(code).toBe(0);
  expect(out).toBe("recovered\n");
  expect(err).toBe("fallback -> backup/b (HTTP 500 bad line)\n");
});
