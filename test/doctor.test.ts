import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "../src/args.ts";
import { collectDoctorChecks, formatDoctorReport, runDoctor } from "../src/doctor.ts";

test("doctor reports missing provider and invalid config files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-doctor-fail-"));
  try {
    await fs.writeFile(path.join(dir, "providers.json"), "{broken");
    const checks = await collectDoctorChecks({
      options: parseArgs(["--doctor"]),
      env: { KERN_CONFIG_DIR: dir },
      cwd: dir,
    });
    const byLabel = Object.fromEntries(checks.map((check) => [check.label, check]));
    expect(byLabel["providers.json"]?.status).toBe("fail");
    expect(byLabel.provider?.status).toBe("fail");
    expect(byLabel.provider?.detail).toContain("no provider configured");
    expect(byLabel.redaction?.status).toBe("ok");
    const report = formatDoctorReport(checks);
    expect(report).toContain("fail provider:");
    expect(report).toContain("doctor found");
    const out = { text: "", write(s: string) { this.text += s; return true; } };
    expect(
      await runDoctor({
        options: parseArgs(["--doctor"]),
        env: { KERN_CONFIG_DIR: dir },
        cwd: dir,
        out,
      }),
    ).toBe(1);
    expect(out.text).toContain("doctor found");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("doctor checks provider key, bounded model list, permissions and redaction", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-doctor-ok-"));
  try {
    const secret = "sk-doctor-secret-value";
    await fs.writeFile(
      path.join(dir, "providers.json"),
      JSON.stringify({ acme: { baseUrl: "http://mock.local/v1", apiKeyEnv: "ACME_KEY", defaultModel: "m1" } }),
      { mode: 0o644 },
    );
    await fs.chmod(path.join(dir, "providers.json"), 0o644).catch(() => {});
    let seenUrl = "";
    let seenAuth = "";
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seenUrl = String(input);
      seenAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? "";
      return new Response(
        JSON.stringify({ data: [{ id: "m1", type: "chat" }, { id: "m2", type: "chat" }] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const checks = await collectDoctorChecks({
      options: parseArgs(["--doctor", "--provider", "acme"]),
      env: { KERN_CONFIG_DIR: dir, ACME_KEY: secret, KERN_BASE_URL: undefined },
      cwd: dir,
      fetchImpl,
    });
    const byLabel = Object.fromEntries(checks.map((check) => [check.label, check]));
    expect(seenUrl).toBe("http://mock.local/v1/models");
    expect(seenAuth).toBe(`Bearer ${secret}`);
    expect(byLabel.provider?.status).toBe("ok");
    expect(byLabel.provider?.detail).toContain("acme");
    expect(byLabel.provider?.detail).not.toContain(secret);
    expect(byLabel["model list"]?.status).toBe("ok");
    expect(byLabel["model list"]?.detail).toContain("2 chat model(s)");
    expect(byLabel["model list"]?.detail).toContain("listed");
    expect(byLabel.redaction?.status).toBe("ok");
    expect(byLabel.redaction?.detail).toContain("tracked");
    expect(byLabel["providers.json"]?.status).toBe("ok");
    if (process.platform !== "win32") {
      expect(byLabel["providers.json permissions"]?.status).toBe("warn");
      expect(byLabel["config dir"]?.status).not.toBe("fail");
    }
    const report = formatDoctorReport(checks);
    expect(report).not.toContain(secret);
    const out = { text: "", write(s: string) { this.text += s; return true; } };
    expect(
      await runDoctor({
        options: parseArgs(["--doctor", "--provider", "acme"]),
        env: { KERN_CONFIG_DIR: dir, ACME_KEY: secret },
        cwd: dir,
        fetchImpl,
        out,
      }),
    ).toBe(0);
    expect(out.text).toContain("doctor passed");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("doctor sanitizes/redacts details and reports truncated lists accurately", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-doctor-sanitize-"));
  try {
    const canary = "sk-doctor-canary-secret";
    await fs.writeFile(
      path.join(dir, "providers.json"),
      JSON.stringify({ bad: { baseUrl: "https://x.test/v1", [canary]: true } }),
    );
    const badChecks = await collectDoctorChecks({
      options: parseArgs(["--doctor"]),
      env: { KERN_CONFIG_DIR: dir, KERN_API_KEY: canary },
      cwd: dir,
      fetchImpl: (async () => {
        throw new Error("unexpected network request");
      }) as unknown as typeof fetch,
    });
    const report = formatDoctorReport(badChecks);
    expect(report).not.toContain(canary);
    expect(report).toContain("[REDACTED]");
    expect(report).not.toMatch(/\x1b/);
    expect(badChecks.some((check) => check.label === "model list")).toBe(false);
    const providersCheck = badChecks.find((check) => check.label === "providers.json");
    expect(providersCheck?.status).toBe("fail");
    expect(providersCheck?.detail).not.toContain("\n");

    const formatted = formatDoctorReport([
      { status: "warn", label: "bad\nlabel", detail: "line1\nline2\x1b[31m" },
    ]);
    expect(formatted).toContain("warn bad label: line1 line2");
    expect(formatted).not.toMatch(/\x1b|\n.*\n.*line2/);

    await fs.writeFile(
      path.join(dir, "providers.json"),
      JSON.stringify({ acme: { baseUrl: "http://mock.local/v1", apiKeyEnv: "ACME_KEY", defaultModel: "zzz" } }),
    );
    const models = Array.from({ length: 205 }, (_, index) => ({
      id: `a${String(index).padStart(3, "0")}`,
      type: "chat",
    }));
    const truncated = await collectDoctorChecks({
      options: parseArgs(["--doctor", "--provider", "acme"]),
      env: { KERN_CONFIG_DIR: dir, ACME_KEY: "ak" },
      cwd: dir,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: models }), { status: 200 })) as unknown as typeof fetch,
    });
    const modelCheck = truncated.find((check) => check.label === "model list");
    expect(modelCheck?.status).toBe("warn");
    expect(modelCheck?.detail).toContain("list truncated");
    expect(modelCheck?.detail).toContain("first 200");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("doctor warns when the selected model is not in the fetched list", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-doctor-model-"));
  try {
    const checks = await collectDoctorChecks({
      options: parseArgs(["--doctor", "--provider", "openai", "--model", "missing-model"]),
      env: { KERN_CONFIG_DIR: dir, OPENAI_API_KEY: "k" },
      cwd: dir,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: [{ id: "other" }] }), { status: 200 })) as unknown as typeof fetch,
    });
    const modelCheck = checks.find((check) => check.label === "model list");
    expect(modelCheck?.status).toBe("warn");
    expect(modelCheck?.detail).toContain("not listed");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("doctor keychain opt-in loads provider keys for resolution and redaction", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-doctor-keychain-"));
  try {
    const secret = "sk-keychain-doctor-secret";
    let seenAuth = "";
    const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seenAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? "";
      return new Response(JSON.stringify({ data: [{ id: "m1", type: "chat" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const keychain = {
      get: (account: string) => (account === "OPENAI_API_KEY" ? secret : undefined),
      set: () => {},
    };
    const checks = await collectDoctorChecks({
      options: parseArgs(["--doctor", "--provider", "openai", "--keychain"]),
      env: { KERN_CONFIG_DIR: dir },
      cwd: dir,
      fetchImpl,
      keychain,
    });
    const byLabel = Object.fromEntries(checks.map((check) => [check.label, check]));
    expect(seenAuth).toBe(`Bearer ${secret}`);
    expect(byLabel.provider?.status).toBe("ok");
    expect(byLabel.provider?.detail).toContain("API key loaded");
    expect(byLabel.provider?.detail).not.toContain(secret);
    expect(byLabel.keychain?.status).toBe("ok");
    expect(byLabel.keychain?.detail).toContain("loaded 1 key");
    expect(byLabel.redaction?.status).toBe("ok");
    expect(byLabel.redaction?.detail).toContain("tracked");
    const report = formatDoctorReport(checks);
    expect(report).not.toContain(secret);

    const envEnabled = await collectDoctorChecks({
      options: parseArgs(["--doctor", "--provider", "openai"]),
      env: { KERN_CONFIG_DIR: dir, KERN_KEYCHAIN: "1" },
      cwd: dir,
      fetchImpl,
      keychain,
    });
    expect(envEnabled.find((check) => check.label === "provider")?.status).toBe("ok");
    expect(envEnabled.find((check) => check.label === "keychain")?.detail).toContain("loaded 1 key");

    let called = false;
    const untouched = await collectDoctorChecks({
      options: parseArgs(["--doctor", "--provider", "openai", "--no-keychain"]),
      env: { KERN_CONFIG_DIR: dir, KERN_KEYCHAIN: "1", OPENAI_API_KEY: secret },
      cwd: dir,
      fetchImpl,
      keychain: {
        get: () => {
          called = true;
          throw new Error("must not be called");
        },
        set: () => {},
      },
    });
    expect(called).toBe(false);
    expect(untouched.find((check) => check.label === "keychain")?.detail).toContain("disabled");
    expect(untouched.find((check) => check.label === "provider")?.status).toBe("ok");

    const failed = await collectDoctorChecks({
      options: parseArgs(["--doctor", "--provider", "openai", "--keychain"]),
      env: { KERN_CONFIG_DIR: dir },
      cwd: dir,
      fetchImpl: (async () => {
        throw new Error("must not fetch without a key");
      }) as unknown as typeof fetch,
      keychain: {
        get: () => {
          throw new Error("keychain locked");
        },
        set: () => {},
      },
    });
    expect(failed.find((check) => check.label === "keychain")?.status).toBe("fail");
    expect(failed.find((check) => check.label === "keychain")?.detail).toContain("lookup failed");
    expect(failed.find((check) => check.label === "provider")?.status).toBe("fail");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
