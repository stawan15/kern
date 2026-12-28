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
      const recent = makeCtx(brain);
      await handleReplCommand("/brain recent", recent.ctx);
      expect(recent.text()).toContain("Galaxy compact clusters");
    } finally {
      await fs.rm(pin.dir, { recursive: true, force: true });
    }
  });
});
