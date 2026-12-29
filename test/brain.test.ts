import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "../src/args.ts";
import {
  BrainError,
  createBrainClient,
  formatBrainRecentLines,
  formatBrainSearchLines,
  resolveBrainConfig,
} from "../src/brain.ts";
import { collectDoctorChecks } from "../src/doctor.ts";
import { isSecretEnvName, secretsFromEnv } from "../src/session.ts";
import { isSensitivePath } from "../src/util/sensitive.ts";
import { buildSystemPrompt } from "../src/agent/prompt.ts";
import { Agent } from "../src/agent/loop.ts";
import { executeTool, describeToolTarget } from "../src/tools/index.ts";
import { createStyle } from "../src/terminal/style.ts";
import { handleReplCommand, type ReplCommandContext } from "../src/terminal/repl.ts";
import type { SessionStore } from "../src/session.ts";
import type { ChatRequest, Message, Provider, StreamEvent } from "../src/types.ts";

const PIN = "test-brain-pin-999";
let server: ReturnType<typeof Bun.serve>;
let base = "";
let logins = 0;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/health") return Response.json({ ok: true, appVersion: "0.10.0" });
      if (url.pathname === "/api/auth/login" && req.method === "POST") {
        logins++;
        const body = (await req.json()) as any;
        if (body?.pin !== PIN) return Response.json({ error: "Invalid PIN" }, { status: 401 });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json", "set-cookie": "sb_auth=secret-cookie-token; Path=/; HttpOnly" },
        });
      }
      if (!(req.headers.get("cookie") || "").includes("sb_auth=secret-cookie-token")) {
        return Response.json({ error: "Authentication required" }, { status: 401 });
      }
      if (url.pathname === "/api/search") {
        return Response.json({
          query: url.searchParams.get("q"),
          results: [
            {
              kind: "message",
              sessionId: "ses_1",
              sessionTitle: "Galaxy compact clusters",
              directory: "/Users/test/deep",
              timeUpdated: Date.UTC(2026, 11, 28, 4, 0),
              snippet: "Only show <mark>active</mark> nodes &amp; keep it compact",
            },
            {
              kind: "wiki",
              wiki: true,
              topic: "second-brain",
              sessionTitle: "second-brain · Notes",
              path: "topics/second-brain/wiki/a.md",
              snippet: "Galaxy notes",
            },
          ],
        });
      }
      if (url.pathname === "/api/sessions") {
        return Response.json({
          total: 2,
          sessions: [
            {
              id: "ses_1",
              title: "Galaxy compact clusters",
              directory: "/Users/test/deep",
              agent: "build",
              model_id: "deepseek-v4.1-flash",
              time_updated: Date.UTC(2026, 11, 28, 4, 0),
              tool_calls: 3,
            },
          ],
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

async function tempPinFile(pin: string): Promise<{ dir: string; file: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-brain-"));
  const file = path.join(dir, "auth.pin");
  await fs.writeFile(file, pin + "\n", { mode: 0o600 });
  return { dir, file };
}

describe("brain config", () => {
  test("parses --brain / --no-brain and disables by default", () => {
    expect(parseArgs(["--brain"]).brain).toBe(true);
    expect(parseArgs(["--no-brain"]).brain).toBe(false);
    expect(parseArgs([]).brain).toBeUndefined();
    expect(resolveBrainConfig({}, {})).toBeUndefined();
    expect(resolveBrainConfig({ brain: false }, { KERN_BRAIN: "1" })).toBeUndefined();
    const cfg = resolveBrainConfig({ brain: true }, { KERN_BRAIN_PIN: " 1234 " });
    expect(cfg?.url).toBe("http://127.0.0.1:4777");
    expect(cfg?.pin).toBe("1234");
    expect(cfg?.pinFile).toContain(path.join(".config", "second-brain", "auth.pin"));
    expect(resolveBrainConfig({}, { KERN_BRAIN: "1", KERN_BRAIN_URL: base + "/" })?.url).toBe(base);
  });

  test("refuses remote URLs unless KERN_BRAIN_ALLOW_REMOTE=1", () => {
    expect(() => resolveBrainConfig({ brain: true }, { KERN_BRAIN_URL: "https://example.com" })).toThrow(
      /loopback/,
    );
    expect(
      resolveBrainConfig(
        { brain: true },
        { KERN_BRAIN_URL: "https://example.com", KERN_BRAIN_ALLOW_REMOTE: "1" },
      )?.url,
    ).toBe("https://example.com");
    expect(() => resolveBrainConfig({ brain: true }, { KERN_BRAIN_URL: "not a url" })).toThrow(/valid URL/);
    expect(() =>
      resolveBrainConfig(
        { brain: true },
        { KERN_BRAIN_URL: "http://example.com", KERN_BRAIN_ALLOW_REMOTE: "1" },
      ),
    ).toThrow(/https/);
  });

  test("validates brain URLs and flag/env precedence", () => {
    expect(resolveBrainConfig({ brain: true }, { KERN_BRAIN: "0" })?.url).toBe("http://127.0.0.1:4777");
    expect(resolveBrainConfig({ brain: false }, { KERN_BRAIN: "1" })).toBeUndefined();
    expect(resolveBrainConfig({ brain: true }, { KERN_BRAIN_URL: "http://localhost:4777" })?.url).toBe(
      "http://localhost:4777",
    );
    expect(resolveBrainConfig({ brain: true }, { KERN_BRAIN_URL: "http://[::1]:4777" })?.url).toBe(
      "http://[::1]:4777",
    );
    expect(resolveBrainConfig({ brain: true }, { KERN_BRAIN_URL: base + "/prefix/path/" })?.url).toBe(
      `${base}/prefix/path`,
    );
    expect(() => resolveBrainConfig({ brain: true }, { KERN_BRAIN_URL: "ftp://127.0.0.1" })).toThrow(/http/);
    expect(() =>
      resolveBrainConfig({ brain: true }, { KERN_BRAIN_URL: "http://user:pass@127.0.0.1:4777" }),
    ).toThrow(/credentials/);
    expect(() =>
      resolveBrainConfig({ brain: true }, { KERN_BRAIN_URL: "http://127.0.0.1:4777/?token=1" }),
    ).toThrow(/query/);
    expect(() =>
      resolveBrainConfig({ brain: true }, { KERN_BRAIN_URL: "http://127.0.0.1:4777/#frag" }),
    ).toThrow(/fragment/);
  });
});

describe("brain client", () => {
  test("logs in once, searches, and formats compact results with links", async () => {
    const pin = await tempPinFile(PIN);
    try {
      logins = 0;
      const client = createBrainClient(resolveBrainConfig({ brain: true }, { KERN_BRAIN_URL: base, KERN_BRAIN_PIN_FILE: pin.file })!);
      const res = await client.search("compact");
      expect(logins).toBe(1);
      expect(res.results.length).toBe(2);
      const lines = formatBrainSearchLines(base, res).join("\n");
      expect(lines).toContain("Only show active nodes & keep it compact");
      expect(lines).not.toContain("&amp;");
      expect(lines).toContain(`${base}/#/s/ses_1`);
      expect(lines).toContain(`${base}/#/wiki?path=topics%2Fsecond-brain%2Fwiki%2Fa.md`);
      const recent = await client.recent();
      expect(logins).toBe(1); // cookie reused
      expect(recent.total).toBe(2);
      expect(formatBrainRecentLines(base, recent).join("\n")).toContain("Galaxy compact clusters");
      expect(await client.health()).toEqual({ ok: true, version: "0.10.0" });
    } finally {
      await fs.rm(pin.dir, { recursive: true, force: true });
    }
  });

  test("missing PIN and wrong PIN fail cleanly without leaking the PIN or cookie", async () => {
    const pin = await tempPinFile("wrong-pin-4242");
    try {
      const missing = createBrainClient({ url: base, pinFile: path.join(pin.dir, "nope.pin"), allowRemote: false });
      await expect(missing.search("x")).rejects.toThrow(/PIN not found/);
      const wrong = createBrainClient({ url: base, pinFile: pin.file, allowRemote: false });
      let message = "";
      try {
        await wrong.search("x");
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("login failed (401)");
      expect(message).not.toContain("wrong-pin-4242");
      expect(message).not.toContain("secret-cookie-token");
    } finally {
      await fs.rm(pin.dir, { recursive: true, force: true });
    }
  });

  test("reports unreachable server cleanly", async () => {
    const pin = await tempPinFile(PIN);
    try {
      const client = createBrainClient({
        url: "http://127.0.0.1:9",
        pinFile: pin.file,
        allowRemote: false,
      });
      await expect(client.search("x")).rejects.toBeInstanceOf(BrainError);
      await expect(client.search("x")).rejects.toThrow(/unreachable/);
    } finally {
      await fs.rm(pin.dir, { recursive: true, force: true });
    }
  });

  test("rejects redirects on every request and retries once after 401", async () => {
    let logins = 0;
    let searches = 0;
    const redirects: Array<string | undefined> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      redirects.push(init?.redirect);
      if (url.endsWith("/api/health")) return Response.json({ ok: true });
      if (url.endsWith("/api/auth/login")) {
        logins++;
        return new Response("{}", {
          status: 200,
          headers: { "set-cookie": `sb_auth=cookie-${logins}; Path=/` },
        });
      }
      if (url.includes("/api/search")) {
        searches++;
        if (searches === 1) return Response.json({ error: "expired" }, { status: 401 });
        return Response.json({ query: "q", results: [] });
      }
      return new Response("missing", { status: 404 });
    }) as unknown as typeof fetch;
    const client = createBrainClient(
      { url: "http://127.0.0.1:4777", pin: "1234", pinFile: "/nope", allowRemote: false },
      fetchImpl,
    );
    await client.health();
    await expect(client.search("q")).resolves.toEqual({ query: "q", results: [] });
    expect(logins).toBe(2);
    expect(searches).toBe(2);
    expect(redirects.length).toBeGreaterThanOrEqual(4);
    expect(redirects.every((value) => value === "error")).toBe(true);
  });

  test("caps oversized success, error and health responses and handles 429", async () => {
    const huge = new Uint8Array(600 * 1024).fill(65);
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/api/auth/login")) {
        return new Response("{}", {
          status: 200,
          headers: { "set-cookie": "sb_auth=c; Path=/" },
        });
      }
      if (url.endsWith("/api/health")) return new Response(huge, { status: 200 });
      if (url.includes("/api/search")) return new Response(huge, { status: 200 });
      return new Response("x", { status: 200 });
    }) as unknown as typeof fetch;
    const client = createBrainClient(
      { url: "http://127.0.0.1:4777", pin: "1234", pinFile: "/nope", allowRemote: false },
      fetchImpl,
    );
    await expect(client.health()).rejects.toThrow(/too large/);
    await expect(client.search("q")).rejects.toThrow(/too large/);

    const errorFetch = (async (url: string) => {
      if (url.endsWith("/api/auth/login")) {
        return new Response("{}", { status: 200, headers: { "set-cookie": "sb_auth=c; Path=/" } });
      }
      return new Response(`error ${"x".repeat(20_000)}`, { status: 500 });
    }) as unknown as typeof fetch;
    const errorClient = createBrainClient(
      { url: "http://127.0.0.1:4777", pin: "1234", pinFile: "/nope", allowRemote: false },
      errorFetch,
    );
    await expect(errorClient.search("q")).rejects.toThrow(/request failed \(500\)/);

    const rateLimited = (async () => new Response("slow down", { status: 429 })) as unknown as typeof fetch;
    const limited = createBrainClient(
      { url: "http://127.0.0.1:4777", pin: "1234", pinFile: "/nope", allowRemote: false },
      rateLimited,
    );
    await expect(limited.search("q")).rejects.toThrow(/rate-limited/);
  });

  test("clips untrusted fields, sanitizes control codes and bounds output", () => {
    const huge = "x".repeat(1000);
    const lines = formatBrainSearchLines("http://127.0.0.1:4777", {
      query: "q\x1b[31m" + huge,
      results: [
        {
          kind: "message\x1b[31m",
          sessionId: "s".repeat(500),
          sessionTitle: "\x1b[31mTitle\x1b[0m" + huge,
          directory: "/dir/" + huge,
          toolName: "t".repeat(500),
          snippet: "\x1b[32msnippet\x1b[0m" + huge,
          timeUpdated: 1e20,
        },
        ...Array.from({ length: 20 }, (_, index) => ({
          kind: "message",
          sessionId: "s".repeat(500) + String(index),
          sessionTitle: "T".repeat(500),
          directory: "/d/" + "D".repeat(500),
          snippet: "S".repeat(500),
          toolName: "t".repeat(500),
        })),
      ],
    });
    const joined = lines.join("\n");
    expect(joined).not.toContain("\x1b");
    expect(joined.length).toBeLessThanOrEqual(4_000);
    expect(joined).toContain("unknown date");
    expect(joined).toContain("output truncated");
    expect(lines[0]).toContain("q");
    const recent = formatBrainRecentLines("http://127.0.0.1:4777", {
      total: 2,
      sessions: [
        {
          id: "id".repeat(200),
          title: "T".repeat(500),
          directory: "D".repeat(500),
          agent: "A".repeat(500),
          model_id: "M".repeat(500),
          time_updated: -1,
          tool_calls: Number.NaN,
        },
      ],
    });
    expect(recent.join("\n").length).toBeLessThan(2000);
    expect(recent.join("\n")).toContain("unknown date");
  });
});

describe("brain_search tool and prompt", () => {
  test("executeTool allows brain_search in plan mode only when a brain client is present", async () => {
    const pin = await tempPinFile(PIN);
    try {
      const brain = createBrainClient({ url: base, pinFile: pin.file, allowRemote: false });
      const res = await executeTool("brain_search", { query: "galaxy", limit: 2 }, { cwd: "/work", mode: "plan", brain });
      expect(res.isError ?? false).toBe(false);
      expect(res.content).toContain("Second Brain search");
      expect(res.content).toContain("Galaxy compact clusters");
      expect(res.meta?.results).toBe(2);
      expect(describeToolTarget("brain_search", { query: "galaxy" })).toBe("galaxy");

      const disabled = await executeTool("brain_search", { query: "x" }, { cwd: "/work", mode: "auto" });
      expect(disabled.isError).toBe(true);
      expect(disabled.content).toContain("not enabled");

      const invalid = await executeTool("brain_search", { query: "x", limit: 99 }, { cwd: "/work", mode: "auto", brain });
      expect(invalid.isError).toBe(true);
    } finally {
      await fs.rm(pin.dir, { recursive: true, force: true });
    }
  });

  test("system prompt mentions brain_search only when enabled", () => {
    expect(buildSystemPrompt({ cwd: "/w", mode: "auto", brainEnabled: true })).toContain("brain_search");
    expect(buildSystemPrompt({ cwd: "/w", mode: "auto" })).not.toContain("brain_search");
    expect(buildSystemPrompt({ cwd: "/w", mode: "plan", brainEnabled: true })).toContain(
      "read, grep and glob, plus brain_search",
    );
  });

  test("brain_search enforces query length and passes the turn signal", async () => {
    let seenQuery = "";
    let seenLimit = 0;
    let seenSignal: AbortSignal | undefined;
    const brain = {
      config: { url: base, pinFile: "/nope", allowRemote: false },
      health: async () => ({ ok: true }),
      search: async (query: string, limit?: number, signal?: AbortSignal) => {
        seenQuery = query;
        seenLimit = limit ?? 0;
        seenSignal = signal;
        return { query, results: [] };
      },
      recent: async () => ({ total: 0, sessions: [] }),
    };
    const controller = new AbortController();
    await executeTool(
      "brain_search",
      { query: "ok", limit: 3 },
      { cwd: "/work", mode: "plan", brain, signal: controller.signal },
    );
    expect(seenQuery).toBe("ok");
    expect(seenLimit).toBe(3);
    expect(seenSignal).toBe(controller.signal);
    const tooLong = await executeTool(
      "brain_search",
      { query: "x".repeat(513) },
      { cwd: "/work", mode: "auto", brain },
    );
    expect(tooLong.isError).toBe(true);
    expect(tooLong.content).toContain("at most 512");
  });

  test("brain secrets are stripped/redacted and PIN paths are sensitive", () => {
    expect(isSecretEnvName("KERN_BRAIN_PIN")).toBe(true);
    expect(isSecretEnvName("KERN_BRAIN_PIN_FILE")).toBe(false);
    expect(secretsFromEnv({ KERN_BRAIN_PIN: "  pin-secret-123  " })).toContain("pin-secret-123");
    expect(isSensitivePath("auth.pin")).toBe(true);
    expect(isSensitivePath(".config/second-brain/auth.pin")).toBe(true);
    expect(isSensitivePath("projects/second-brain/readme.md")).toBe(false);
  });

  test("doctor checks brain connectivity, PIN permissions and redacts the PIN", async () => {
    const pin = await tempPinFile(PIN);
    try {
      await fs.chmod(pin.file, 0o644).catch(() => {});
      const checks = await collectDoctorChecks({
        options: parseArgs(["--doctor", "--brain"]),
        env: { KERN_BRAIN_URL: base, KERN_BRAIN_PIN_FILE: pin.file, KERN_CONFIG_DIR: pin.dir },
        cwd: pin.dir,
        fetchImpl: (async () =>
          Response.json({ ok: true, appVersion: "0.10.0" })) as unknown as typeof fetch,
      });
      const byLabel = Object.fromEntries(checks.map((check) => [check.label, check]));
      expect(byLabel.brain?.status).toBe("ok");
      expect(byLabel.brain?.detail).toContain("reachable");
      if (process.platform !== "win32") {
        expect(byLabel["brain PIN permissions"]?.status).toBe("warn");
      }
      expect(byLabel.redaction?.detail).toContain("tracked");
      expect(JSON.stringify(checks)).not.toContain(PIN);
    } finally {
      await fs.rm(pin.dir, { recursive: true, force: true });
    }
  });

  test("agent exposes brain_search only with a brain client", async () => {
    const requests: ChatRequest[] = [];
    const provider: Provider = {
      id: "scripted",
      async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
        requests.push({ ...req, messages: [...req.messages] });
        yield { type: "text", text: "ok" };
      },
    };
    const brain = {
      config: { url: base, pinFile: "/nope", allowRemote: false },
      health: async () => ({ ok: true }),
      search: async () => ({ query: "q", results: [] }),
      recent: async () => ({ total: 0, sessions: [] }),
    };
    const withBrain = new Agent({ provider, model: "m", cwd: "/w", mode: "plan", brainClient: brain });
    for await (const _ of withBrain.run("hi")) {
      // drain
    }
    expect(requests[0]?.tools.map((t) => t.name)).toContain("brain_search");
    expect(requests[0]?.system).toContain("brain_search");

    const plain: Provider = {
      id: "plain",
      async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
        requests.push({ ...req, messages: [...req.messages] });
        yield { type: "text", text: "ok" };
      },
    };
    const without = new Agent({ provider: plain, model: "m", cwd: "/w", mode: "plan" });
    for await (const _ of without.run("hi")) {
      // drain
    }
    expect(requests[1]?.tools.map((t) => t.name)).not.toContain("brain_search");
  });
});

describe("REPL /brain command", () => {
  test("prints results when enabled and a hint when disabled", async () => {
    const style = createStyle(false);
    const makeCtx = (brain?: any): { ctx: ReplCommandContext; text: () => string } => {
      const out: string[] = [];
      const ctx: ReplCommandContext = {
        agent: {
          get messages() {
            return [] as Message[];
          },
          getMode: () => "auto",
          setMode: () => {},
          getChanges: () => [],
          estimateContextTokens: () => 0,
          compact: async () => ({ before: 0, after: 0, summarized: 0, kept: 0 }),
          undo: async () => ({ restored: [], remaining: 0 }),
        },
        runtime: {
          cwd: "/work",
          provider: "openai",
          model: "m",
          store: {} as SessionStore,
          secrets: [],
          noSession: false,
          allowSensitive: false,
          bashSandbox: false,
          ...(brain ? { brain } : {}),
        },
        style,
        out: (data) => out.push(data),
        err: (data) => out.push(data),
        clearConversation: () => {},
      };
      return { ctx, text: () => out.join("") };
    };

    const disabled = makeCtx();
    expect(await handleReplCommand("/brain", disabled.ctx)).toBe("handled");
    expect(disabled.text()).toContain("Second Brain is disabled");

    const pin = await tempPinFile(PIN);
    try {
      const brain = createBrainClient({ url: base, pinFile: pin.file, allowRemote: false });
      const enabled = makeCtx(brain);
      expect(await handleReplCommand("/brain galaxy", enabled.ctx)).toBe("handled");
      expect(enabled.text()).toContain("Second Brain search");
      const status = makeCtx(brain);
      await handleReplCommand("/brain", status.ctx);
      expect(status.text()).toContain("Second Brain enabled");
      const statusArg = makeCtx(brain);
      await handleReplCommand("/brain status", statusArg.ctx);
      expect(statusArg.text()).toContain("Second Brain enabled");
      const recent = makeCtx(brain);
      await handleReplCommand("/brain recent", recent.ctx);
      expect(recent.text()).toContain("Galaxy compact clusters");
    } finally {
      await fs.rm(pin.dir, { recursive: true, force: true });
    }
  });
});
