import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Agent } from "../src/agent/loop.ts";
import { parseArgs } from "../src/args.ts";
import { createCliRuntime } from "../src/cli.ts";
import { buildRuntimeConfig } from "../src/config.ts";
import { PRESETS } from "../src/providers/index.ts";
import { SessionStore, type SessionWriter } from "../src/session.ts";

type RuntimeAgent = Pick<Agent, "setProvider" | "setModel" | "setSession" | "setSessionId">;

function fakeAgent() {
  const calls = {
    providers: 0,
    models: [] as string[],
    sessions: [] as Array<string | undefined>,
    sessionIds: [] as Array<string | undefined>,
  };
  const agent = {
    setProvider: () => {
      calls.providers++;
    },
    setModel: (model: string) => {
      calls.models.push(model);
    },
    setSession: (session?: { id: string }) => {
      calls.sessions.push(session?.id);
    },
    setSessionId: (id?: string) => {
      calls.sessionIds.push(id);
    },
  } as unknown as RuntimeAgent;
  return { agent, calls };
}

test("createCliRuntime connects with a session key, creates a session lazily and redacts", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-"));
  try {
    const cfg = buildRuntimeConfig(
      parseArgs(["--model", "forced-model"]),
      { KERN_CONFIG_DIR: dir },
      dir,
      { allowUnconfigured: true },
    );
    expect(cfg.needsProviderSetup).toBe(true);
    expect(cfg.pendingModel).toBe("forced-model");

    const store = new SessionStore(dir);
    const secrets: string[] = [];
    const sessionBox: { session?: SessionWriter } = {};
    const { agent, calls } = fakeAgent();
    const { runtime, effectiveEnv, sessionKeys } = createCliRuntime({
      cfg,
      agent,
      store,
      secrets,
      sessionBox,
      env: {},
    });

    expect(runtime.provider).toBe("");
    expect(runtime.model).toBe("");
    expect(sessionBox.session).toBeUndefined();
    await expect(fs.access(path.join(dir, "sessions"))).rejects.toThrow();

    expect(() => runtime.setSessionKey!("OPENAI_API_KEY", "bad\nkey")).toThrow("visible ASCII");
    expect(secrets).toEqual([]);
    await expect(runtime.switchProvider!("openai")).rejects.toThrow("OPENAI_API_KEY");
    expect(sessionBox.session).toBeUndefined();
    expect(calls.models).toEqual([]);

    runtime.setSessionKey!("OPENAI_API_KEY", "  sk-runtime-secret  ");
    expect(secrets).toContain("sk-runtime-secret");
    expect(effectiveEnv().OPENAI_API_KEY).toBe("sk-runtime-secret");
    expect(sessionKeys.env().OPENAI_API_KEY).toBe("sk-runtime-secret");
    expect(runtime.listProviders?.().find((choice) => choice.name === "openai")?.available).toBe(
      true,
    );

    const switched = await runtime.switchProvider!("openai");
    expect(switched).toEqual({ provider: "openai", model: "forced-model" });
    expect(calls.providers).toBe(1);
    expect(calls.models).toEqual(["forced-model"]);
    const session = sessionBox.session;
    expect(session).toBeDefined();
    expect(runtime.session).toBe(session);
    expect(calls.sessions).toEqual([session!.id]);
    expect(calls.sessionIds).toHaveLength(1);

    await session!.append({ role: "user", content: "my key is sk-runtime-secret" });
    const files = await fs.readdir(path.join(dir, "sessions"));
    expect(files).toHaveLength(1);
    const text = await fs.readFile(path.join(dir, "sessions", files[0]!), "utf8");
    const meta = JSON.parse(text.split("\n")[0]!);
    expect(meta).toMatchObject({ type: "meta", provider: "openai", model: "forced-model" });
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain("sk-runtime-secret");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("createCliRuntime applies pendingModel only to the requested provider and clears it", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-mismatch-"));
  try {
    const cfg = buildRuntimeConfig(
      parseArgs(["--provider", "anthropic", "--model", "claude-x"]),
      { KERN_CONFIG_DIR: dir },
      dir,
      { allowUnconfigured: true },
    );
    expect(cfg.requestedProvider).toBe("anthropic");
    expect(cfg.pendingModel).toBe("claude-x");
    const store = new SessionStore(dir);
    const sessionBox: { session?: SessionWriter } = {};
    const { agent } = fakeAgent();
    const { runtime } = createCliRuntime({
      cfg,
      agent,
      store,
      secrets: [],
      sessionBox,
      env: {},
    });
    runtime.setSessionKey!("OPENAI_API_KEY", "sk-open");
    runtime.setSessionKey!("ANTHROPIC_API_KEY", "ak");
    expect(await runtime.switchProvider!("openai")).toEqual({
      provider: "openai",
      model: PRESETS.openai!.defaultModel,
    });
    expect(await runtime.switchProvider!("anthropic")).toEqual({
      provider: "anthropic",
      model: PRESETS.anthropic!.defaultModel,
    });
    expect(await fs.readdir(path.join(dir, "sessions"))).toHaveLength(1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("createCliRuntime applies pendingModel when the requested provider connects", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-match-"));
  try {
    const cfg = buildRuntimeConfig(
      parseArgs(["--provider", "anthropic", "--model", "claude-x"]),
      { KERN_CONFIG_DIR: dir },
      dir,
      { allowUnconfigured: true },
    );
    const sessionBox: { session?: SessionWriter } = {};
    const { agent } = fakeAgent();
    const { runtime } = createCliRuntime({
      cfg,
      agent,
      store: new SessionStore(dir),
      secrets: [],
      sessionBox,
      env: {},
    });
    runtime.setSessionKey!("ANTHROPIC_API_KEY", "ak");
    expect(await runtime.switchProvider!("anthropic")).toEqual({
      provider: "anthropic",
      model: "claude-x",
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
