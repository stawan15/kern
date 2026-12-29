import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SessionStore, SessionWriter } from "../src/session.ts";
import { createStyle } from "../src/terminal/style.ts";
import {
  clearReplConversation,
  handleReplCommand,
  parseReplApprovalChoice,
  replSigintAction,
  type ReplCommandContext,
  type ReplRuntime,
} from "../src/terminal/repl.ts";
import type { Message, Mode } from "../src/types.ts";
import { formatReplHelp } from "../src/terminal/transcript.ts";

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
      setSession: (session?: SessionWriter) =>
        events.push(`setSession:${session?.id ?? "undefined"}`),
      setSessionId: (id?: string) =>
        events.push(`setSessionId:${id?.startsWith("ses_") ? "ephemeral" : id}`),
    };
    await clearReplConversation({ runtime, agent });
    expect(events).toEqual(["clear", "setSession:undefined", "setSessionId:ephemeral"]);
    expect(runtime.session).toBeUndefined();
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
    expect(h.text()).toContain("mode: auto (use /mode auto|plan|ask)");
    expect(await handleReplCommand("/mode plan", h.ctx)).toBe("handled");
    expect(h.calls.modes).toEqual(["plan"]);
    expect(h.text()).toContain("mode set to plan (read-only: read, grep and glob)");
    expect(await handleReplCommand("/mode AUTO", h.ctx)).toBe("handled");
    expect(h.calls.modes).toEqual(["plan", "auto"]);
    expect(await handleReplCommand("/mode ask", h.ctx)).toBe("handled");
    expect(h.calls.modes).toEqual(["plan", "auto", "ask"]);
    expect(h.text()).toContain("write, edit and bash ask for approval");
    await handleReplCommand("/mode invalid", h.ctx);
    expect(h.errors()).toContain("usage: /mode [auto|plan|ask]");
  });

  test("handles /status and /diff output", async () => {
    const h = makeCommandContext({
      messages: 3,
      changes: [{ path: "src/a.ts", added: 2, removed: 1, tool: "edit" }],
    });
    await handleReplCommand("/status", h.ctx);
    const status = h.text();
    expect(status).toContain("mode: auto (use /mode auto|plan|ask)");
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
    expect(h.text()).toContain("compacted 2 older messages (kept 1 message) | ~1000 -> ~250 tokens");
    expect(h.text()).not.toMatch(/[^\x20-\x7e\n]/);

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

  test("handles /update and auto-update toggle", async () => {
    const h = makeCommandContext();
    let auto = false;
    const setCalls: boolean[] = [];
    const signal = new AbortController().signal;
    h.ctx.signal = signal;
    h.ctx.runtime.update = async (options) => {
      expect(options?.signal).toBe(signal);
      options?.onProgress?.("downloading kern 0.2.0...");
      return {
        status: "updated",
        from: "0.1.0",
        to: "0.2.0",
        path: "/usr/local/bin/kern",
      };
    };
    h.ctx.runtime.getAutoUpdate = () => auto;
    h.ctx.runtime.setAutoUpdate = (enabled) => {
      auto = enabled;
      setCalls.push(enabled);
    };
    expect(await handleReplCommand("/update", h.ctx)).toBe("handled");
    expect(h.text()).toContain("downloading kern 0.2.0...");
    expect(h.text()).toContain("updated kern 0.1.0 -> 0.2.0");
    expect(h.text()).toContain("restart kern to use the new version");
    expect(h.text()).not.toContain("→");
    h.ctx.runtime.autoUpdateEnvOverride = () => false;
    await handleReplCommand("/update auto", h.ctx);
    expect(h.text()).toContain("auto-update: off (saved in config.json · overridden by KERN_AUTO_UPDATE=0 this run; use /update auto on|off)");
    h.ctx.runtime.autoUpdateEnvOverride = undefined;
    await handleReplCommand("/update auto", h.ctx);
    expect(h.text()).toContain("auto-update: off (saved in config.json; use /update auto on|off)");
    await handleReplCommand("/update auto on", h.ctx);
    expect(setCalls).toEqual([true]);
    expect(auto).toBe(true);
    expect(h.text()).toContain("auto-update on (saved in config.json)");
    await handleReplCommand("/update auto off", h.ctx);
    expect(setCalls).toEqual([true, false]);
    expect(auto).toBe(false);
    await handleReplCommand("/update auto maybe", h.ctx);
    expect(h.errors()).toContain("usage: /update [auto on|off]");
    await handleReplCommand("/update nonsense", h.ctx);
    expect(h.errors()).toContain("usage: /update [auto on|off]");

    const upToDate = makeCommandContext();
    upToDate.ctx.runtime.update = async () => ({
      status: "up-to-date",
      current: "0.1.0",
      latest: "0.1.0",
    });
    await handleReplCommand("/update", upToDate.ctx);
    expect(upToDate.text()).toContain("kern 0.1.0 is up to date");

    const skipped = makeCommandContext();
    skipped.ctx.runtime.update = async () => ({
      status: "skipped",
      reason: "self-update requires the compiled kern binary",
    });
    await handleReplCommand("/update", skipped.ctx);
    expect(skipped.text()).toContain("update skipped: self-update requires the compiled kern binary");

    const unavailable = makeCommandContext();
    await handleReplCommand("/update", unavailable.ctx);
    expect(unavailable.errors()).toContain("updating is not available");
    await handleReplCommand("/update auto on", unavailable.ctx);
    expect(unavailable.errors()).toContain("auto-update setting is not available");

    const failing = makeCommandContext();
    failing.ctx.runtime.update = async () => {
      throw new Error("network down");
    };
    await handleReplCommand("/update", failing.ctx);
    expect(failing.errors()).toContain("update failed: network down");

    const saveFails = makeCommandContext();
    saveFails.ctx.runtime.setAutoUpdate = () => {
      throw new Error("disk full");
    };
    await handleReplCommand("/update auto on", saveFails.ctx);
    expect(saveFails.errors()).toContain("could not save auto-update: disk full");
  });

  test("sanitizes dynamic values in plain command output", async () => {
    const h = makeCommandContext({
      changes: [{ path: "bad\x1b[31m\npath", added: 1, removed: 0, tool: "write" }],
    });
    h.ctx.runtime.cwd = "/work\x1b]52;c;Zg==\x07\nforged";
    h.ctx.runtime.provider = "pro\x1b[2Jv";
    h.ctx.runtime.model = "m\nnext";
    h.ctx.agent.undo = async () => ({
      restored: ["a\x1b[31m.txt\nnext"],
      remaining: 0,
    });
    await handleReplCommand("/status", h.ctx);
    await handleReplCommand("/diff", h.ctx);
    await handleReplCommand("/undo", h.ctx);
    const text = h.text();
    expect(text).not.toContain("\x1b");
    expect(text).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    const lines = text.split("\n");
    expect(lines).toContain("cwd: /work forged");
    expect(lines).toContain("model: prov/m next");
    expect(lines).toContain("bad path  +1 -0");
    expect(lines).toContain("restored 1 file: a.txt next");
  });

  test("forwards abort signals to undo and compact operations", async () => {
    const h = makeCommandContext();
    const undoController = new AbortController();
    let undoSignal: AbortSignal | undefined;
    h.ctx.signal = undoController.signal;
    h.ctx.agent.undo = (_count, signal) => {
      undoSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("undo cancelled")), { once: true });
      });
    };
    const pendingUndo = handleReplCommand("/undo", h.ctx);
    await Promise.resolve();
    undoController.abort();
    await pendingUndo;
    expect(undoSignal).toBe(undoController.signal);
    expect(undoSignal?.aborted).toBe(true);
    expect(h.errors()).toContain("undo failed: undo cancelled");

    const compactController = new AbortController();
    let compactSignal: AbortSignal | undefined;
    h.ctx.signal = compactController.signal;
    h.ctx.agent.compact = (signal) => {
      compactSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new Error("compact aborted")),
          { once: true },
        );
      });
    };
    const pendingCompact = handleReplCommand("/compact", h.ctx);
    await Promise.resolve();
    compactController.abort();
    await pendingCompact;
    expect(compactSignal).toBe(compactController.signal);
    expect(h.errors()).toContain("compact failed: compact aborted");
  });

  test("replSigintAction aborts busy work and closes on double press", () => {
    let aborts = 0;
    const abort = () => {
      aborts++;
    };
    expect(
      replSigintAction({ busy: true, now: 5000, lastSigint: 4999, abort }),
    ).toEqual({ action: "abort", lastSigint: 0 });
    expect(aborts).toBe(1);
    const now = 1_000_000;
    const first = replSigintAction({ busy: false, now, lastSigint: 0, abort });
    expect(first).toEqual({ action: "hint", lastSigint: now });
    expect(aborts).toBe(1);
    expect(
      replSigintAction({ busy: false, now: now + 1000, lastSigint: first.lastSigint, abort }),
    ).toEqual({ action: "close", lastSigint: 0 });
    expect(
      replSigintAction({ busy: false, now: now + 3000, lastSigint: first.lastSigint, abort }),
    ).toEqual({ action: "hint", lastSigint: now + 3000 });
    expect(aborts).toBe(1);
  });

  test("handles /export markdown transcript inside the workspace", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-repl-export-"));
    try {
      const h = makeCommandContext({ messages: 2 });
      h.ctx.runtime.cwd = dir;
      h.ctx.runtime.session = { id: "ses_demo" } as unknown as SessionWriter;
      h.ctx.runtime.secrets = ["sk-repl-secret"];
      expect(await handleReplCommand("/export", h.ctx)).toBe("handled");
      const file = path.join(dir, "kern-transcript-ses_demo.md");
      expect(await fs.readFile(file, "utf8")).toContain("## User");
      expect(h.text()).toContain("exported 2 messages to kern-transcript-ses_demo.md");
      expect(await handleReplCommand("/export ../escape.md", h.ctx)).toBe("handled");
      expect(h.errors()).toContain("export failed:");
      expect(h.errors()).toContain("outside the workspace");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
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

test("formatReplHelp lists custom commands before exit", () => {
  const help = formatReplHelp(createStyle(false), [
    { name: "review", description: "Review changes" },
  ]);
  expect(help).toContain("/review  Review changes");
  expect(help.indexOf("/review")).toBeLessThan(help.indexOf("/exit"));
  expect(help).toContain("/undo");
});

test("handleReplCommand handles /fallback and /redo including errors", async () => {
  const h = makeCommandContext();
  let current: { name: string; model: string } | undefined;
  h.ctx.runtime.setFallback = (spec) => {
    if (spec === "off") {
      current = undefined;
      return undefined;
    }
    if (spec === "bad") throw new Error("unknown provider");
    current = { name: "anthropic", model: "claude-x" };
    return current;
  };
  h.ctx.agent.getFallback = () => current;
  await handleReplCommand("/fallback", h.ctx);
  expect(h.text()).toContain("fallback: off");
  await handleReplCommand("/fallback anthropic/claude-x", h.ctx);
  expect(h.text()).toContain("fallback set to anthropic/claude-x");
  await handleReplCommand("/fallback", h.ctx);
  expect(h.text()).toContain("fallback: anthropic/claude-x");
  await handleReplCommand("/fallback off", h.ctx);
  expect(h.text()).toContain("fallback disabled for this run");
  await handleReplCommand("/fallback bad", h.ctx);
  expect(h.errors()).toContain("fallback failed: unknown provider");
  const noFallback = makeCommandContext();
  await handleReplCommand("/fallback anthropic", noFallback.ctx);
  expect(noFallback.errors()).toContain("fallback is not available");

  const redos: Array<number | undefined> = [];
  h.ctx.agent.redo = async (count) => {
    redos.push(count);
    return { restored: ["a.txt"], remaining: 2 };
  };
  await handleReplCommand("/redo", h.ctx);
  expect(redos).toEqual([1]);
  expect(h.text()).toContain("redid 1 file: a.txt");
  expect(h.text()).toContain("2 redoable changes left in this session");
  await handleReplCommand("/redo 2", h.ctx);
  expect(redos).toEqual([1, 2]);
  await handleReplCommand("/redo 0", h.ctx);
  expect(h.errors()).toContain("usage: /redo [count 1..50]");
  const failing = makeCommandContext();
  failing.ctx.agent.redo = async () => {
    throw new Error("nothing to redo");
  };
  await handleReplCommand("/redo", failing.ctx);
  expect(failing.errors()).toContain("redo failed: nothing to redo");
  const unavailable = makeCommandContext();
  await handleReplCommand("/redo", unavailable.ctx);
  expect(unavailable.errors()).toContain("redo is not available");
});

test("handleReplCommand /status shows checkpoints and fallback when available", async () => {
  const h = makeCommandContext();
  h.ctx.agent.getUndoCount = () => 3;
  h.ctx.agent.getRedoCount = () => 1;
  h.ctx.agent.getFallback = () => ({ name: "backup", model: "b-model" });
  await handleReplCommand("/status", h.ctx);
  expect(h.text()).toContain("checkpoints: 3 undo | 1 redo (write/edit only; bash not tracked)");
  expect(h.text()).toContain("fallback: backup/b-model");
});

test("parseReplApprovalChoice approves y/a and denies blanks or anything else", () => {
  expect(parseReplApprovalChoice("y")).toBe("approve");
  expect(parseReplApprovalChoice(" YES ")).toBe("approve");
  expect(parseReplApprovalChoice("a")).toBe("all");
  expect(parseReplApprovalChoice("all")).toBe("all");
  expect(parseReplApprovalChoice("")).toBe("deny");
  expect(parseReplApprovalChoice("n")).toBe("deny");
  expect(parseReplApprovalChoice("no")).toBe("deny");
  expect(parseReplApprovalChoice("maybe")).toBe("deny");
});
