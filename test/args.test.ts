import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs, ArgsError } from "../src/args.ts";
import { buildRuntimeConfig } from "../src/config.ts";

test("parseArgs defaults and flags", () => {
  expect(parseArgs([])).toMatchObject({ mode: "auto", continueSession: false, noSession: false, noTui: false });
  expect(parseArgs(["--no-tui"]).noTui).toBe(true);
  expect(() => parseArgs(["--no-tui=1"])).toThrow(ArgsError);
  expect(parseArgs(["--provider=openai", "--model", "m", "--mode", "plan", "-p", "hello", "--max-steps=5"])).toMatchObject({
    provider: "openai",
    model: "m",
    mode: "plan",
    print: "hello",
    maxSteps: 5,
  });
  expect(parseArgs(["--no-session"]).noSession).toBe(true);
  expect(parseArgs(["-c"]).continueSession).toBe(true);
  expect(() => parseArgs(["-c", "--no-session"])).toThrow(ArgsError);
  expect(() => parseArgs(["--unknown"])).toThrow(ArgsError);
  expect(() => parseArgs(["--mode", "fast"])).toThrow(ArgsError);
  expect(() => parseArgs(["--continue", "--session", "x"])).toThrow(ArgsError);
  expect(() => parseArgs(["-p"])).toThrow(ArgsError);
  expect(parseArgs(["--allow-sensitive"]).allowSensitive).toBe(true);
  expect(parseArgs(["--bash-sandbox"]).bashSandbox).toBe(true);
  expect(parseArgs(["--no-bash-sandbox"]).bashSandbox).toBe(false);
  expect(() => parseArgs(["--bash-sandbox=1"])).toThrow(ArgsError);
  expect(() => parseArgs(["--allow-sensitive=1"])).toThrow(ArgsError);
  expect(parseArgs(["--effort", "high"]).effort).toBe("high");
  expect(parseArgs(["--effort=medium"]).effort).toBe("medium");
  expect(parseArgs(["--effort", "off"]).effort).toBe("off");
  expect(parseArgs(["--effort", "none"]).effort).toBe("off");
  expect(() => parseArgs(["--effort", "max"])).toThrow(ArgsError);
  expect(() => parseArgs(["--effort", " "])).toThrow(ArgsError);
  expect(parseArgs(["--theme", "auto"]).theme).toBe("auto");
  expect(parseArgs(["--theme", "system"]).theme).toBe("auto");
  expect(parseArgs(["--theme", "sky-day"]).theme).toBe("sky-day");
  expect(parseArgs(["--theme=pink"]).theme).toBe("pink-night");
  expect(parseArgs(["--theme", "minimal"]).theme).toBe("minimal");
  expect(() => parseArgs(["--theme", "neon"])).toThrow("--theme must be auto, pink-night, sky-day or minimal");
  expect(() => parseArgs(["--theme", " "])).toThrow(ArgsError);
  expect(() => parseArgs(["--auto-update", "--theme", "sky-day"])).toThrow("must be used alone");
  expect(parseArgs(["--no-usage"]).noUsage).toBe(true);
  expect(() => parseArgs(["--no-usage=1"])).toThrow(ArgsError);
  expect(parseArgs(["-p", "hi", "--json"]).json).toBe(true);
  expect(() => parseArgs(["--json"])).toThrow("--json requires -p/--print");
  expect(() => parseArgs(["-p", "hi", "--json=1"])).toThrow(ArgsError);
  expect(parseArgs(["--keychain"]).keychain).toBe(true);
  expect(parseArgs(["--no-keychain"]).keychain).toBe(false);
  expect(() => parseArgs(["--keychain=1"])).toThrow(ArgsError);
  expect(parseArgs(["--update"]).update).toBe(true);
  expect(parseArgs(["--auto-update"]).autoUpdate).toBe(true);
  expect(parseArgs(["--no-auto-update"]).autoUpdate).toBe(false);
  expect(() => parseArgs(["--update=1"])).toThrow(ArgsError);
  expect(() => parseArgs(["--auto-update", "--update"])).toThrow("--update cannot be combined");
  expect(() => parseArgs(["--auto-update", "--no-tui"])).toThrow("must be used alone");
  expect(() => parseArgs(["--auto-update", "--brain"])).toThrow("must be used alone");
  expect(() => parseArgs(["--no-auto-update", "--update"])).toThrow("--update cannot be combined");
  expect(() => parseArgs(["--auto-update", "-p", "hi"])).toThrow("must be used alone");
});

test("buildRuntimeConfig honors sensitive, sandbox, effort and usage env overrides", () => {
  const base = {
    OPENAI_API_KEY: "k",
    KERN_CONFIG_DIR: path.join(os.tmpdir(), "kern-args-config-missing"),
  };
  expect(buildRuntimeConfig(parseArgs([]), { ...base, KERN_ALLOW_SENSITIVE: "true" }, "/tmp")).toMatchObject({
    allowSensitive: true,
    bashSandbox: false,
    usage: true,
  });
  expect(buildRuntimeConfig(parseArgs([]), { ...base, KERN_BASH_SANDBOX: "1" }, "/tmp").bashSandbox).toBe(true);
  expect(
    buildRuntimeConfig(parseArgs(["--no-bash-sandbox"]), { ...base, KERN_BASH_SANDBOX: "1" }, "/tmp").bashSandbox,
  ).toBe(false);
  expect(
    buildRuntimeConfig(parseArgs(["--bash-sandbox"]), { ...base, KERN_BASH_SANDBOX: "0" }, "/tmp").bashSandbox,
  ).toBe(true);
  expect(buildRuntimeConfig(parseArgs([]), { ...base, KERN_EFFORT: "low" }, "/tmp").effort).toBe("low");
  expect(
    buildRuntimeConfig(parseArgs(["--effort", "high"]), { ...base, KERN_EFFORT: "low" }, "/tmp").effort,
  ).toBe("high");
  expect(
    buildRuntimeConfig(parseArgs(["--effort", "off"]), { ...base, KERN_EFFORT: "high" }, "/tmp").effort,
  ).toBeUndefined();
  expect(() =>
    buildRuntimeConfig(parseArgs([]), { ...base, KERN_EFFORT: "turbo" }, "/tmp"),
  ).toThrow("KERN_EFFORT");
  expect(buildRuntimeConfig(parseArgs([]), { ...base, KERN_USAGE: "0" }, "/tmp").usage).toBe(false);
  expect(buildRuntimeConfig(parseArgs([]), { ...base, KERN_USAGE: "false" }, "/tmp").usage).toBe(false);
  expect(buildRuntimeConfig(parseArgs(["--no-usage"]), { ...base }, "/tmp").usage).toBe(false);
  expect(buildRuntimeConfig(parseArgs([]), base, "/tmp").autoUpdate).toBe(false);
  expect(buildRuntimeConfig(parseArgs([]), base, "/tmp").theme).toBe("auto");
  expect(buildRuntimeConfig(parseArgs(["--theme", "minimal"]), base, "/tmp").theme).toBe("minimal");
  expect(buildRuntimeConfig(parseArgs(["--theme", "auto"]), base, "/tmp").theme).toBe("auto");
  expect(buildRuntimeConfig(parseArgs([]), { ...base, KERN_AUTO_UPDATE: "1" }, "/tmp").autoUpdate).toBe(true);
  expect(buildRuntimeConfig(parseArgs([]), { ...base, KERN_AUTO_UPDATE: "off" }, "/tmp").autoUpdate).toBe(false);
  expect(() =>
    buildRuntimeConfig(parseArgs([]), { ...base, KERN_AUTO_UPDATE: "maybe" }, "/tmp"),
  ).toThrow("KERN_AUTO_UPDATE");
});

test("buildRuntimeConfig reads autoUpdate from config.json with env override", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-auto-update-config-"));
  try {
    await fs.writeFile(
      path.join(dir, "config.json"),
      JSON.stringify({ modelOverrides: {}, autoUpdate: true }),
    );
    const env = { OPENAI_API_KEY: "k", KERN_CONFIG_DIR: dir };
    expect(buildRuntimeConfig(parseArgs([]), env, "/tmp").autoUpdate).toBe(true);
    expect(buildRuntimeConfig(parseArgs([]), { ...env, KERN_AUTO_UPDATE: "0" }, "/tmp").autoUpdate).toBe(false);
    expect(buildRuntimeConfig(parseArgs([]), { ...env, KERN_AUTO_UPDATE: "true" }, "/tmp").autoUpdate).toBe(true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("buildRuntimeConfig loads custom providers from providers.json", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-config-custom-"));
  try {
    await fs.writeFile(
      path.join(dir, "providers.json"),
      JSON.stringify({
        acme: {
          protocol: "openai",
          baseUrl: "https://api.acme.test/v1",
          apiKeyEnv: "ACME_KEY",
          defaultModel: "acme-1",
        },
      }),
    );
    const cfg = buildRuntimeConfig(
      parseArgs(["--provider", "acme", "--base-url", "https://override.acme.test/v1"]),
      { ACME_KEY: "ak", KERN_CONFIG_DIR: dir },
      "/tmp/workspace",
    );
    expect(cfg.provider).toMatchObject({
      name: "acme",
      protocol: "openai",
      baseUrl: "https://override.acme.test/v1",
      apiKey: "ak",
      model: "acme-1",
    });
    expect(cfg.baseUrl).toBe("https://override.acme.test/v1");
    expect(cfg.customProviders.acme?.apiKeyEnv).toBe("ACME_KEY");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("buildRuntimeConfig resolves provider, cwd and env", () => {
  const cfg = buildRuntimeConfig(
    parseArgs(["--provider", "openai", "--model", "m1"]),
    { OPENAI_API_KEY: "sk-test", KERN_CONFIG_DIR: "/tmp/kern-cfg" },
    "/tmp/workspace",
  );
  expect(cfg.provider).toMatchObject({
    name: "openai",
    protocol: "openai",
    model: "m1",
    apiKey: "sk-test",
  });
  expect(cfg.cwd).toBe(path.resolve("/tmp/workspace"));
  expect(cfg.configDir).toBe("/tmp/kern-cfg");
});

test("buildRuntimeConfig can defer missing provider credentials for interactive setup", () => {
  const env = { KERN_CONFIG_DIR: path.join(os.tmpdir(), "kern-args-config-missing") };
  const cfg = buildRuntimeConfig(parseArgs([]), env, "/tmp", { allowUnconfigured: true });
  expect(cfg.needsProviderSetup).toBe(true);
  expect(cfg.provider).toMatchObject({ name: "openai", apiKey: "", model: "not-connected" });
  expect(
    buildRuntimeConfig(parseArgs(["--provider", "openai"]), env, "/tmp", {
      allowUnconfigured: true,
    }).needsProviderSetup,
  ).toBe(true);
  expect(() =>
    buildRuntimeConfig(parseArgs([]), env, "/tmp"),
  ).toThrow("no provider configured");
  expect(() =>
    buildRuntimeConfig(parseArgs(["--provider", "nope"]), env, "/tmp", {
      allowUnconfigured: true,
    }),
  ).toThrow("unknown provider");
  expect(
    buildRuntimeConfig(parseArgs([]), { ...env, OPENAI_API_KEY: "k" }, "/tmp", {
      allowUnconfigured: true,
    }).needsProviderSetup,
  ).toBe(false);

  const flagged = buildRuntimeConfig(
    parseArgs(["--provider", " anthropic ", "--model", " claude-x "]),
    env,
    "/tmp",
    { allowUnconfigured: true },
  );
  expect(flagged.requestedProvider).toBe("anthropic");
  expect(flagged.pendingModel).toBe("claude-x");
  const envProvider = buildRuntimeConfig(
    parseArgs([]),
    { ...env, KERN_PROVIDER: " anthropic " },
    "/tmp",
    { allowUnconfigured: true },
  );
  expect(envProvider.requestedProvider).toBe("anthropic");
  expect(envProvider.pendingModel).toBeUndefined();
});

test("buildRuntimeConfig defers keyed provider/model setup for interactive TUI", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-args-setup-"));
  try {
    const custom = buildRuntimeConfig(
      parseArgs(["--provider", "custom", "--base-url", "http://mock.local/v1"]),
      { KERN_CONFIG_DIR: dir, KERN_API_KEY: "k" },
      dir,
      { allowUnconfigured: true },
    );
    expect(custom.needsProviderSetup).toBe(true);
    expect(custom.requestedProvider).toBe("custom");
    expect(custom.pendingModel).toBeUndefined();

    await fs.writeFile(
      path.join(dir, "providers.json"),
      JSON.stringify({ acme: { baseUrl: "https://acme.test/v1", apiKeyEnv: "ACME_KEY" } }),
    );
    const keyed = buildRuntimeConfig(
      parseArgs(["--provider", "acme"]),
      { KERN_CONFIG_DIR: dir, ACME_KEY: "ak" },
      dir,
      { allowUnconfigured: true },
    );
    expect(keyed.needsProviderSetup).toBe(true);
    expect(keyed.requestedProvider).toBe("acme");
    expect(() =>
      buildRuntimeConfig(parseArgs(["--provider", "acme"]), { KERN_CONFIG_DIR: dir, ACME_KEY: "ak" }, dir),
    ).toThrow("no model selected");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("buildRuntimeConfig validates conflicting session flags", () => {
  expect(() =>
    buildRuntimeConfig(
      parseArgs(["--session", "abc", "--no-session"]),
      { OPENAI_API_KEY: "k", KERN_CONFIG_DIR: path.join(os.tmpdir(), "kern-args-config-missing") },
      "/tmp",
    ),
  ).toThrow();
});

test("buildRuntimeConfig reads and overrides the persisted TUI theme", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-theme-config-"));
  try {
    await fs.writeFile(
      path.join(dir, "config.json"),
      JSON.stringify({ modelOverrides: {}, theme: "sky-day" }),
    );
    const env = { OPENAI_API_KEY: "k", KERN_CONFIG_DIR: dir };
    expect(buildRuntimeConfig(parseArgs([]), env, "/tmp").theme).toBe("sky-day");
    expect(buildRuntimeConfig(parseArgs(["--theme", "pink-night"]), env, "/tmp").theme).toBe("pink-night");
    await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ modelOverrides: {}, theme: "neon" }));
    expect(() => buildRuntimeConfig(parseArgs([]), env, "/tmp")).toThrow("theme must be one of");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
