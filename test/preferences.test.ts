import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildRuntimeConfig } from "../src/config.ts";
import { parseArgs } from "../src/args.ts";
import {
  loadPreferences,
  preferencesPath,
  saveAutoUpdate,
  saveDefaultModel,
  saveTheme,
} from "../src/preferences.ts";
import { resolveProvider } from "../src/providers/index.ts";

test("preferences save model overrides atomically without secrets", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-prefs-"));
  try {
    expect(loadPreferences(dir)).toEqual({ modelOverrides: {} });
    expect(saveDefaultModel(dir, "openai", "  gpt-saved  ")).toBe("gpt-saved");
    saveDefaultModel(dir, "opencode-go", "kimi-k3");
    expect(loadPreferences(dir)).toEqual({
      modelOverrides: { openai: "gpt-saved", "opencode-go": "kimi-k3" },
    });
    const file = preferencesPath(dir);
    const text = await fs.readFile(file, "utf8");
    expect(JSON.parse(text)).toEqual({
      modelOverrides: { openai: "gpt-saved", "opencode-go": "kimi-k3" },
    });
    if (process.platform !== "win32") {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    }

    expect(() => saveDefaultModel(dir, "bad name", "m")).toThrow("invalid provider name");
    expect(() => saveDefaultModel(dir, "openai", "bad\nmodel")).toThrow("control characters");
    expect(() => saveDefaultModel(dir, "openai", "x".repeat(300))).toThrow("too long");

    await fs.writeFile(file, "{broken");
    expect(() => loadPreferences(dir)).toThrow("invalid JSON");
    await fs.writeFile(file, JSON.stringify({ modelOverrides: { openai: 1 } }));
    expect(() => loadPreferences(dir)).toThrow("model must be a string");
    await fs.writeFile(file, JSON.stringify({ modelOverrides: {}, extra: true }));
    expect(() => loadPreferences(dir)).toThrow("unknown field");
    await fs.writeFile(file, '{"modelOverrides":{"__proto__":"m"}}');
    expect(() => loadPreferences(dir)).toThrow("invalid provider name");
    await fs.writeFile(file, '{"modelOverrides":{"constructor":"m"}}');
    const parsed = loadPreferences(dir).modelOverrides;
    expect(Object.hasOwn(parsed, "constructor")).toBe(true);
    expect(parsed["constructor"]).toBe("m");
    expect(Object.getPrototypeOf(parsed)).toBeNull();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("preferences persist opt-in autoUpdate and preserve model overrides", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-prefs-auto-"));
  try {
    expect(loadPreferences(dir).autoUpdate).toBeUndefined();
    saveDefaultModel(dir, "openai", "gpt");
    expect(saveAutoUpdate(dir, true)).toBe(true);
    expect(loadPreferences(dir)).toEqual({
      modelOverrides: { openai: "gpt" },
      autoUpdate: true,
    });
    const file = preferencesPath(dir);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      modelOverrides: { openai: "gpt" },
      autoUpdate: true,
    });
    saveDefaultModel(dir, "openai", "gpt-2");
    expect(loadPreferences(dir)).toEqual({
      modelOverrides: { openai: "gpt-2" },
      autoUpdate: true,
    });
    expect(saveAutoUpdate(dir, false)).toBe(false);
    expect(loadPreferences(dir)).toEqual({
      modelOverrides: { openai: "gpt-2" },
      autoUpdate: false,
    });
    await fs.writeFile(file, JSON.stringify({ modelOverrides: {}, autoUpdate: "yes" }));
    expect(() => loadPreferences(dir)).toThrow("autoUpdate must be a boolean");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("saved model overrides resolve after KERN_MODEL and before preset defaults", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-prefs-resolve-"));
  try {
    saveDefaultModel(dir, "openai", "saved-model");
    const cfg = buildRuntimeConfig(
      parseArgs(["--provider", "openai"]),
      { KERN_CONFIG_DIR: dir, OPENAI_API_KEY: "k" },
      dir,
    );
    expect(cfg.provider.model).toBe("saved-model");
    expect(cfg.modelOverrides.openai).toBe("saved-model");
    expect(
      buildRuntimeConfig(
        parseArgs(["--provider", "openai"]),
        { KERN_CONFIG_DIR: dir, OPENAI_API_KEY: "k", KERN_MODEL: "env-model" },
        dir,
      ).provider.model,
    ).toBe("env-model");
    expect(
      buildRuntimeConfig(
        parseArgs(["--provider", "openai", "--model", "cli-model"]),
        { KERN_CONFIG_DIR: dir, OPENAI_API_KEY: "k" },
        dir,
      ).provider.model,
    ).toBe("cli-model");
    expect(
      resolveProvider({
        provider: "openai",
        env: { OPENAI_API_KEY: "k" },
        modelOverrides: { openai: "override-model" },
      }).model,
    ).toBe("override-model");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("preferences persist the TUI theme and preserve other preferences", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-prefs-theme-"));
  try {
    expect(loadPreferences(dir).theme).toBeUndefined();
    saveDefaultModel(dir, "openai", "gpt");
    saveAutoUpdate(dir, true);
    expect(saveTheme(dir, "sky-day")).toBe("sky-day");
    expect(saveTheme(dir, "auto")).toBe("auto");
    expect(saveTheme(dir, "sky-day")).toBe("sky-day");
    expect(loadPreferences(dir)).toEqual({
      modelOverrides: { openai: "gpt" },
      autoUpdate: true,
      theme: "sky-day",
    });
    const file = preferencesPath(dir);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      modelOverrides: { openai: "gpt" },
      autoUpdate: true,
      theme: "sky-day",
    });
    saveDefaultModel(dir, "openai", "gpt-2");
    saveAutoUpdate(dir, false);
    expect(loadPreferences(dir)).toEqual({
      modelOverrides: { openai: "gpt-2" },
      autoUpdate: false,
      theme: "sky-day",
    });
    expect(() => saveTheme(dir, "bogus" as never)).toThrow("invalid theme");
    await fs.writeFile(file, JSON.stringify({ modelOverrides: {}, theme: "neon" }));
    expect(() => loadPreferences(dir)).toThrow("theme must be one of");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
