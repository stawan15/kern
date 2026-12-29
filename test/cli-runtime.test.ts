import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Agent } from "../src/agent/loop.ts";
import { parseArgs } from "../src/args.ts";
import { createCliRuntime } from "../src/cli.ts";
import { buildRuntimeConfig } from "../src/config.ts";
import { ModelCatalog } from "../src/models.ts";
import { PRESETS } from "../src/providers/index.ts";
import { SessionStore, type SessionWriter } from "../src/session.ts";
import { ProviderMenu } from "../src/terminal/provider-menu.ts";
import type { TuiCommandContext, TuiHeaderInfo, TuiModel } from "../src/terminal/tui.ts";
import { connectProviderFromMenu } from "../src/terminal/tui.ts";

type RuntimeAgent = Pick<Agent, "setProvider" | "setModel" | "setSession" | "setSessionId" | "setFallback">;

function fakeAgent() {
  const calls = {
    providers: 0,
    models: [] as string[],
    sessions: [] as Array<string | undefined>,
    sessionIds: [] as Array<string | undefined>,
    providerNames: [] as Array<string | undefined>,
    fallbacks: [] as Array<string | undefined>,
  };
  const agent = {
    setProvider: (_provider?: unknown, name?: string) => {
      calls.providers++;
      calls.providerNames.push(name);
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
    setFallback: (fallback?: { name: string; model: string }) => {
      calls.fallbacks.push(fallback ? `${fallback.name}/${fallback.model}` : undefined);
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
    expect(calls.providerNames).toEqual(["openai"]);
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

test("createCliRuntime fetches picker models for custom providers without defaultModel", async () => {
  const seen: Array<{ url: string; auth: string | undefined }> = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url: String(input), auth: headers.Authorization });
    return new Response(JSON.stringify({ data: [{ id: "z-model" }, { id: "a-model" }] }), {
      status: 200,
    });
  }) as unknown as typeof fetch;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-models-"));
  try {
    const cfg = buildRuntimeConfig(
      parseArgs(["--provider", "custom", "--base-url", "http://mock.local/v1", "--model", "mock-model"]),
      { KERN_CONFIG_DIR: dir, KERN_API_KEY: "kern-key" },
      dir,
    );
    expect(cfg.needsProviderSetup).toBe(false);
    const { runtime } = createCliRuntime({
      cfg,
      agent: fakeAgent().agent,
      store: new SessionStore(dir),
      secrets: [],
      sessionBox: {},
      env: { KERN_API_KEY: "kern-key" },
      modelCatalog: new ModelCatalog({ fetchImpl }),
    });
    const result = await runtime.fetchProviderModels!("custom");
    expect(result.models).toEqual(["a-model", "z-model"]);
    expect(seen).toEqual([{ url: "http://mock.local/v1/models", auth: "Bearer kern-key" }]);

    await fs.writeFile(
      path.join(dir, "providers.json"),
      JSON.stringify({ acme: { baseUrl: "http://acme.local/v1", apiKeyEnv: "ACME_KEY" } }),
    );
    const cfg2 = buildRuntimeConfig(parseArgs([]), { KERN_CONFIG_DIR: dir }, dir, {
      allowUnconfigured: true,
    });
    expect(cfg2.needsProviderSetup).toBe(true);
    const secrets2: string[] = [];
    const { runtime: runtime2 } = createCliRuntime({
      cfg: cfg2,
      agent: fakeAgent().agent,
      store: new SessionStore(dir),
      secrets: secrets2,
      sessionBox: {},
      env: {},
      modelCatalog: new ModelCatalog({ fetchImpl }),
    });
    runtime2.setSessionKey!("ACME_KEY", "sk-acme");
    await runtime2.switchProvider!("acme", "acme-model");
    const result2 = await runtime2.fetchProviderModels!("acme");
    expect(result2.models).toEqual(["a-model", "z-model"]);
    expect(seen[1]).toEqual({ url: "http://acme.local/v1/models", auth: "Bearer sk-acme" });
    expect(secrets2).toContain("sk-acme");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("createCliRuntime remembers models per provider and saves defaults", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-memory-"));
  try {
    const cfg = buildRuntimeConfig(
      parseArgs(["--no-session"]),
      { KERN_CONFIG_DIR: dir },
      dir,
      { allowUnconfigured: true },
    );
    const { runtime } = createCliRuntime({
      cfg,
      agent: fakeAgent().agent,
      store: new SessionStore(dir),
      secrets: [],
      sessionBox: {},
      env: {},
    });
    runtime.setSessionKey!("OPENAI_API_KEY", "sk-open");
    runtime.setSessionKey!("ANTHROPIC_API_KEY", "ak");
    expect(await runtime.switchProvider!("openai", "m-open")).toEqual({
      provider: "openai",
      model: "m-open",
    });
    expect(await runtime.switchProvider!("anthropic")).toEqual({
      provider: "anthropic",
      model: PRESETS.anthropic!.defaultModel,
    });
    runtime.rememberModel!("anthropic", "claude-remembered");
    expect(await runtime.switchProvider!("anthropic")).toEqual({
      provider: "anthropic",
      model: "claude-remembered",
    });
    expect(await runtime.switchProvider!("openai")).toEqual({
      provider: "openai",
      model: "m-open",
    });

    runtime.setProviderDefaultModel!("anthropic", "claude-default");
    expect(cfg.modelOverrides.anthropic).toBe("claude-default");
    expect(await runtime.switchProvider!("anthropic")).toEqual({
      provider: "anthropic",
      model: "claude-default",
    });
    const reloaded = buildRuntimeConfig(
      parseArgs(["--provider", "anthropic"]),
      { KERN_CONFIG_DIR: dir, ANTHROPIC_API_KEY: "ak" },
      dir,
    );
    expect(reloaded.provider.model).toBe("claude-default");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("createCliRuntime exposes auto-update preference and update hooks", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-update-"));
  try {
    const cfg = buildRuntimeConfig(
      parseArgs([]),
      { KERN_CONFIG_DIR: dir, OPENAI_API_KEY: "k" },
      dir,
    );
    expect(cfg.autoUpdate).toBe(false);
    const { agent } = fakeAgent();
    const { runtime } = createCliRuntime({
      cfg,
      agent,
      store: new SessionStore(dir),
      secrets: [],
      sessionBox: {},
      env: {},
    });
    expect(runtime.getAutoUpdate?.()).toBe(false);
    expect(runtime.update).toBeDefined();
    const result = await runtime.update!();
    expect(result).toEqual({
      status: "skipped",
      reason: "self-update requires the compiled kern binary",
    });
    expect(runtime.autoUpdateEnvOverride?.()).toBeUndefined();
    runtime.setAutoUpdate!(true);
    expect(cfg.autoUpdate).toBe(true);
    expect(runtime.getAutoUpdate?.()).toBe(true);
    const saved = JSON.parse(await fs.readFile(path.join(dir, "config.json"), "utf8"));
    expect(saved).toEqual({ modelOverrides: {}, autoUpdate: true });
    runtime.setAutoUpdate!(false);
    expect(cfg.autoUpdate).toBe(false);
    expect(runtime.getAutoUpdate?.()).toBe(false);
    expect(JSON.parse(await fs.readFile(path.join(dir, "config.json"), "utf8"))).toEqual({
      modelOverrides: {},
      autoUpdate: false,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("createCliRuntime clears and replaces session keys and secret tracking", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-clear-"));
  try {
    const cfg = buildRuntimeConfig(
      parseArgs(["--no-session"]),
      { KERN_CONFIG_DIR: dir },
      dir,
      { allowUnconfigured: true },
    );
    const secrets: string[] = [];
    const { runtime, effectiveEnv, sessionKeys } = createCliRuntime({
      cfg,
      agent: fakeAgent().agent,
      store: new SessionStore(dir),
      secrets,
      sessionBox: {},
      env: {},
    });
    runtime.setSessionKey!("OPENAI_API_KEY", "sk-first");
    expect(sessionKeys.get("OPENAI_API_KEY")).toBe("sk-first");
    expect(runtime.getSessionKey?.("OPENAI_API_KEY")).toBe("sk-first");
    expect(secrets).toEqual(["sk-first"]);
    runtime.setSessionKey!("OPENAI_API_KEY", "sk-second");
    expect(sessionKeys.get("OPENAI_API_KEY")).toBe("sk-second");
    expect(secrets).toEqual(["sk-second"]);
    runtime.clearSessionKey!("OPENAI_API_KEY");
    expect(sessionKeys.get("OPENAI_API_KEY")).toBeUndefined();
    expect(effectiveEnv().OPENAI_API_KEY).toBeUndefined();
    expect(secrets).toEqual([]);
    expect(runtime.listProviders?.().find((choice) => choice.name === "openai")?.available).toBe(
      false,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test("createCliRuntime defers keychain saves to persistSessionKey", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-keychain-"));
  try {
    const cfg = buildRuntimeConfig(
      parseArgs(["--no-session"]),
      { KERN_CONFIG_DIR: dir },
      dir,
      { allowUnconfigured: true },
    );
    const saved: Array<[string, string]> = [];
    const secrets: string[] = [];
    const { runtime, sessionKeys } = createCliRuntime({
      cfg,
      agent: fakeAgent().agent,
      store: new SessionStore(dir),
      secrets,
      sessionBox: {},
      env: {},
      keychainSave: (name, secret) => saved.push([name, secret]),
    });
    runtime.setSessionKey!("OPENAI_API_KEY", "sk-keychain");
    expect(saved).toEqual([]);
    expect(sessionKeys.get("OPENAI_API_KEY")).toBe("sk-keychain");
    expect(secrets).toEqual(["sk-keychain"]);
    runtime.persistSessionKey!("OPENAI_API_KEY");
    expect(saved).toEqual([["OPENAI_API_KEY", "sk-keychain"]]);
    sessionKeys.set("OPENAI_API_KEY", "sk-newer");
    runtime.persistSessionKey!("OPENAI_API_KEY");
    expect(saved.at(-1)).toEqual(["OPENAI_API_KEY", "sk-newer"]);

    const failing = createCliRuntime({
      cfg,
      agent: fakeAgent().agent,
      store: new SessionStore(dir),
      secrets: [],
      sessionBox: {},
      env: {},
      keychainSave: () => {
        throw new Error("could not save API key to OS keychain");
      },
    });
    failing.runtime.setSessionKey!("OPENAI_API_KEY", "sk-fail");
    expect(failing.sessionKeys.get("OPENAI_API_KEY")).toBe("sk-fail");
    expect(() => failing.runtime.persistSessionKey!("OPENAI_API_KEY")).toThrow(
      "could not save API key to OS keychain",
    );
    expect(failing.sessionKeys.get("OPENAI_API_KEY")).toBe("sk-fail");

    const noKeychain = createCliRuntime({
      cfg,
      agent: fakeAgent().agent,
      store: new SessionStore(dir),
      secrets: [],
      sessionBox: {},
      env: {},
    });
    expect(noKeychain.runtime.persistSessionKey).toBeUndefined();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("provider Connect persists to the keychain only after a successful switch", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-connect-"));
  try {
    const cfg = buildRuntimeConfig(
      parseArgs(["--no-session"]),
      { KERN_CONFIG_DIR: dir },
      dir,
      { allowUnconfigured: true },
    );
    const { agent } = fakeAgent();
    const saved = new Map<string, string>();
    const handle = createCliRuntime({
      cfg,
      agent,
      store: new SessionStore(dir),
      secrets: [],
      sessionBox: {},
      env: {},
      keychainSave: (name, secret) => saved.set(name, secret),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const model = {
      addNotice: (notice: { lines?: string[] }) => notices.push((notice.lines ?? []).join("\n")),
      addError: (message: string) => errors.push(message),
    } as unknown as TuiModel;
    const info = { version: "", model: "none", mode: "auto", cwd: dir } as unknown as TuiHeaderInfo;
    const ctx = {
      agent,
      info,
      runtime: handle.runtime,
      model,
      write: () => {},
      finish: () => {},
      clearConversation: () => {},
    } as unknown as TuiCommandContext;
    const menu = new ProviderMenu();

    expect(
      await connectProviderFromMenu(menu, ctx, {
        name: "missing-provider",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        apiKey: "sk-new",
        model: "m",
      }),
    ).toBe("error");
    expect(saved.size).toBe(0);
    expect(handle.sessionKeys.get("ANTHROPIC_API_KEY")).toBeUndefined();

    expect(
      await connectProviderFromMenu(menu, ctx, {
        name: "anthropic",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        apiKey: "sk-new",
        model: "claude-test",
      }),
    ).toBe("connected");
    expect(saved.get("ANTHROPIC_API_KEY")).toBe("sk-new");
    expect(handle.sessionKeys.get("ANTHROPIC_API_KEY")).toBe("sk-new");
    expect(notices.at(-1)).toContain("saved to OS keychain");

    expect(
      await connectProviderFromMenu(menu, ctx, {
        name: "missing-provider",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        apiKey: "sk-fail",
        model: "m",
      }),
    ).toBe("error");
    expect(saved.get("ANTHROPIC_API_KEY")).toBe("sk-new");
    expect(handle.sessionKeys.get("ANTHROPIC_API_KEY")).toBe("sk-new");
    expect(errors).toEqual([]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("createCliRuntime fetches OpenCode Go models with a session key at the documented endpoint", async () => {
  const seen: Array<{ url: string; auth: string | undefined }> = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url: String(input), auth: headers.Authorization });
    return new Response(
      JSON.stringify({
        data: [
          { id: "deepseek-v4.1-flash", type: "chat" },
          { id: "text-embedding-3-small", type: "embedding" },
          { id: "kimi-k3", type: "chat", limit: { context: 1048576 } },
        ],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-ocgo-"));
  try {
    const cfg = buildRuntimeConfig(
      parseArgs(["--provider", "opencode-go"]),
      { KERN_CONFIG_DIR: dir },
      dir,
      { allowUnconfigured: true },
    );
    expect(cfg.needsProviderSetup).toBe(true);
    const { runtime } = createCliRuntime({
      cfg,
      agent: fakeAgent().agent,
      store: new SessionStore(dir),
      secrets: [],
      sessionBox: {},
      env: {},
      modelCatalog: new ModelCatalog({ fetchImpl }),
    });
    runtime.setSessionKey!("OPENCODE_API_KEY", "oc-session-key");
    await runtime.switchProvider!("opencode-go");
    const result = await runtime.fetchProviderModels!("opencode-go");
    expect(result.models).toEqual(["deepseek-v4.1-flash", "kimi-k3"]);
    expect(seen).toEqual([
      { url: "https://opencode.ai/inference/go/v1/models", auth: "Bearer oc-session-key" },
    ]);
    expect(runtime.getContextLimit!("opencode-go", "kimi-k3")).toBe(1048576);
    expect(runtime.getContextLimit!("opencode-go", "unknown")).toBeUndefined();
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

test("createCliRuntime resolves and clears fallback providers and adds secrets", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-runtime-fallback-"));
  try {
    const env = {
      OPENAI_API_KEY: "openai-key",
      ANTHROPIC_API_KEY: "anthropic-key",
      KERN_CONFIG_DIR: dir,
    };
    const cfg = buildRuntimeConfig(
      parseArgs(["--provider", "openai", "--model", "gpt-primary"]),
      env,
      dir,
    );
    const secrets: string[] = [];
    const { agent, calls } = fakeAgent();
    const { runtime } = createCliRuntime({
      cfg,
      agent,
      store: new SessionStore(dir),
      secrets,
      sessionBox: {},
      env,
    });
    expect(runtime.setFallback!("anthropic/claude-fallback")).toEqual({
      name: "anthropic",
      model: "claude-fallback",
    });
    expect(calls.fallbacks).toEqual(["anthropic/claude-fallback"]);
    expect(secrets).toContain("anthropic-key");
    expect(runtime.setFallback!("off")).toBeUndefined();
    expect(calls.fallbacks).toEqual(["anthropic/claude-fallback", undefined]);
    expect(runtime.setFallback!("none")).toBeUndefined();
    expect(() => runtime.setFallback!("openai/gpt-primary")).toThrow(
      "fallback matches active provider/model",
    );
    expect(() => runtime.setFallback!("unknown-provider")).toThrow("unknown provider");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
