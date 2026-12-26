import { describe, expect, test } from "bun:test";
import type { SessionStore, SessionWriter } from "../src/session.ts";
import { createStyle } from "../src/terminal/style.ts";
import {
  clearReplConversation,
  handleReplCommand,
  type ReplCommandContext,
  type ReplRuntime,
} from "../src/terminal/repl.ts";
import type { Message, Mode } from "../src/types.ts";

function makeRuntime(create: SessionStore["create"]): ReplRuntime {
  return {
    cwd: "/work",
    provider: "openai",
    model: "mock",
    store: { create } as unknown as SessionStore,
    secrets: ["secret"],
    session: { id: "old-session" } as unknown as SessionWriter,
    noSession: false,
    allowSensitive: false,
    bashSandbox: false,
  };
}

describe("clearReplConversation", () => {
  test("creates the replacement session before clearing the agent", async () => {
    const events: string[] = [];
    const next = { id: "new-session" } as unknown as SessionWriter;
    const runtime = makeRuntime(async () => {
      events.push("create");
      return next;
    });
    const agent = {
      clear: () => events.push("clear"),
      setSession: (session?: SessionWriter) => events.push(`setSession:${session?.id ?? "none"}`),
      setSessionId: (id?: string) => events.push(`setSessionId:${id}`),
    };
    await clearReplConversation({ runtime, agent });
    expect(events).toEqual(["create", "clear", "setSession:new-session", "setSessionId:ses_newsession"]);
    expect(runtime.session).toBe(next);
  });

  test("leaves the conversation intact when session creation fails", async () => {
    const events: string[] = [];
    const old = { id: "old-session" } as unknown as SessionWriter;
    const runtime = makeRuntime(async () => {
      throw new Error("disk full");
    });
    runtime.session = old;
    const agent = {
      clear: () => events.push("clear"),
      setSession: () => events.push("setSession"),
      setSessionId: () => events.push("setSessionId"),
    };
    await expect(clearReplConversation({ runtime, agent })).rejects.toThrow("disk full");
    expect(events).toEqual([]);
    expect(runtime.session).toBe(old);
  });

  test("clears without creating a session when sessions are disabled", async () => {
    const events: string[] = [];
    const runtime = makeRuntime(async () => {
      events.push("create");
      throw new Error("should not create");
    });
    runtime.noSession = true;
    const agent = {
      clear: () => events.push("clear"),
      setSession: () => events.push("setSession"),
      setSessionId: (id?: string) => events.push(`setSessionId:${id?.startsWith("ses_") ? "ephemeral" : id}`),
    };
    await clearReplConversation({ runtime, agent });
    expect(events).toEqual(["clear", "setSessionId:ephemeral"]);
  });
});

function makeCommandContext(options: { mode?: Mode; messages?: number; changes?: Array<{ path: string; added: number; removed: number; tool: "write" | "edit" }> } = {}) {
  let mode: Mode = options.mode ?? "auto";
  const out: string[] = [];
  const err: string[] = [];
  const calls = {
    modes: [] as Mode[],
    undos: [] as Array<number | undefined>,
    compacts: 0,
    cleared: 0,
  };
  let changes = options.changes ?? [];
  const messages: Message[] = Array.from({ length: options.messages ?? 2 }, () => ({
    role: "user" as const,
    content: "hi",
  }));
  const style = createStyle(false);
  const ctx: ReplCommandContext = {
    agent: {
      get messages() {
        return messages;
      },
      getMode: () => mode,
      setMode: (next: Mode) => {
        mode = next;
        calls.modes.push(next);
      },
      getChanges: () => changes,
      estimateContextTokens: () => 1000,
      compact: async () => ({
        before: 1000,
        after: 250,
        summarized: 2,
        kept: 1,
      }),
      undo: async (count) => {
        calls.undos.push(count);
        return { restored: ["a.txt"], remaining: 1 };
      },
    },
    runtime: {
      cwd: "/work",
      provider: "openai",
      model: "m1",
      store: {} as SessionStore,
      secrets: [],
      noSession: false,
      allowSensitive: false,
      bashSandbox: false,
      getContextLimit: () => 10_000,
    },
    style,
    out: (data) => out.push(data),
    err: (data) => err.push(data),
    clearConversation: () => {
      calls.cleared++;
    },
  };
  return {
    ctx,
    style,
    out,
    err,
    calls,
    text: () => out.join(""),
    errors: () => err.join(""),
    setChanges: (value: typeof changes) => {
      changes = value;
    },
  };
}

describe("handleReplCommand", () => {
  test("handles /mode with validation and current mode output", async () => {
    const h = makeCommandContext();
    expect(await handleReplCommand("/mode", h.ctx)).toBe("handled");
    expect(h.text()).toContain("mode: auto (use /mode auto|plan)");
    expect(await handleReplCommand("/mode plan", h.ctx)).toBe("handled");
    expect(h.calls.modes).toEqual(["plan"]);
    expect(h.text()).toContain("mode set to plan (read-only: read, grep and glob)");
    expect(await handleReplCommand("/mode AUTO", h.ctx)).toBe("handled");
    expect(h.calls.modes).toEqual(["plan", "auto"]);
    await handleReplCommand("/mode invalid", h.ctx);
    expect(h.errors()).toContain("usage: /mode [auto|plan]");
  });

  test("handles /status and /diff output", async () => {
    const h = makeCommandContext({
      messages: 3,
      changes: [{ path: "src/a.ts", added: 2, removed: 1, tool: "edit" }],
    });
    await handleReplCommand("/status", h.ctx);
    const status = h.text();
    expect(status).toContain("mode: auto (use /mode auto|plan)");
    expect(status).toContain("model: openai/m1");
    expect(status).toContain("cwd: /work");
    expect(status).toContain("messages: 3");
    expect(status).toContain("context:");
    expect(status).toContain("changed files: 1");
    expect(status).not.toMatch(/[^\x20-\x7e\n]/);
    await handleReplCommand("/diff", h.ctx);
    expect(h.text()).toContain("src/a.ts  +2 -1");
    h.setChanges([]);
    await handleReplCommand("/diff", h.ctx);
    expect(h.text()).toContain("No files changed in this session yet.");
  });

  test("handles /undo and /compact including errors", async () => {
    const h = makeCommandContext();
    expect(await handleReplCommand("/undo", h.ctx)).toBe("handled");
    expect(h.calls.undos).toEqual([1]);
    expect(h.text()).toContain("restored 1 file: a.txt");
    expect(h.text()).toContain("1 undoable change left in this session");
    await handleReplCommand("/undo 2", h.ctx);
    expect(h.calls.undos).toEqual([1, 2]);
    await handleReplCommand("/undo 0", h.ctx);
    expect(h.errors()).toContain("usage: /undo [count 1..50]");
    await handleReplCommand("/compact", h.ctx);
    expect(h.calls.compacts).toBe(0);
    expect(h.text()).toContain("compacted 2 older messages (kept 1 message) · ~1000 -> ~250 tokens");

    const failing = makeCommandContext();
    failing.ctx.agent.undo = async () => {
      throw new Error("nothing to undo");
    };
    failing.ctx.agent.compact = async () => {
      throw new Error("not enough conversation to compact");
    };
    await handleReplCommand("/undo", failing.ctx);
    expect(failing.errors()).toContain("undo failed: nothing to undo");
    await handleReplCommand("/compact", failing.ctx);
    expect(failing.errors()).toContain("compact failed: not enough conversation to compact");
  });

  test("handles /help, /clear, /exit and non-commands", async () => {
    const h = makeCommandContext();
    expect(await handleReplCommand("/help", h.ctx)).toBe("handled");
    expect(h.text()).toContain("Commands:");
    expect(await handleReplCommand("/clear", h.ctx)).toBe("handled");
    expect(h.calls.cleared).toBe(1);
    expect(h.text()).toContain("conversation cleared");
    expect(await handleReplCommand("/exit", h.ctx)).toBe("exit");
    expect(await handleReplCommand("/quit", h.ctx)).toBe("exit");
    expect(await handleReplCommand("/nope", h.ctx)).toBe("not-command");
    expect(await handleReplCommand("hello", h.ctx)).toBe("not-command");
  });
});
