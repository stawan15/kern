import { describe, expect, test } from "bun:test";
import type { SessionStore, SessionWriter } from "../src/session.ts";
import { clearReplConversation, type ReplRuntime } from "../src/terminal/repl.ts";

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
