import { expect, test } from "bun:test";
import { ConfigError } from "../src/providers/errors.ts";
import {
  SystemKeychain,
  providerKeyEnvNames,
  withKeychainEnv,
  type CommandResult,
  type CommandRunner,
} from "../src/keychain.ts";

function runner(
  handler: (command: string, args: string[], input?: string) => CommandResult,
): { run: CommandRunner; calls: Array<{ command: string; args: string[]; input?: string }> } {
  const calls: Array<{ command: string; args: string[]; input?: string }> = [];
  return {
    calls,
    run: (command, args, input) => {
      calls.push({ command, args, ...(input !== undefined ? { input } : {}) });
      return handler(command, args, input);
    },
  };
}

test("macOS keychain adapter reads, saves via stdin and handles missing items", () => {
  const secret = "sk-keychain-secret";
  const fake = runner((_command, args) => {
    if (args[0] === "find-generic-password") {
      return { status: 0, stdout: `${secret}\n`, stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  });
  const keychain = new SystemKeychain({ platform: "darwin", run: fake.run });
  expect(keychain.get("OPENAI_API_KEY")).toBe(secret);
  keychain.set("OPENAI_API_KEY", secret);
  expect(fake.calls[0]).toEqual({
    command: "security",
    args: ["find-generic-password", "-s", "kern", "-a", "OPENAI_API_KEY", "-w"],
  });
  expect(fake.calls[1]?.command).toBe("security");
  expect(fake.calls[1]?.args).toEqual(["-i"]);
  const hex = Buffer.from(secret, "utf8").toString("hex");
  expect(fake.calls[1]?.input).toBe(`add-generic-password -U -s kern -a OPENAI_API_KEY -X ${hex}\n`);
  expect(fake.calls[1]?.args.join(" ")).not.toContain(secret);
  expect(fake.calls[1]?.input).not.toContain(secret);

  const missing = new SystemKeychain({
    platform: "darwin",
    run: () => ({ status: 44, stdout: "", stderr: "" }),
  });
  expect(missing.get("OPENAI_API_KEY")).toBeUndefined();
  const readFailed = new SystemKeychain({
    platform: "darwin",
    run: () => ({ status: 1, stdout: "", stderr: `denied for ${secret}` }),
  });
  try {
    readFailed.get("OPENAI_API_KEY");
    throw new Error("expected read failure");
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    expect(String(error)).toContain("could not read API key from macOS keychain");
    expect(String(error)).not.toContain(secret);
  }
  const unavailable = new SystemKeychain({
    platform: "darwin",
    run: () => ({ status: null, stdout: "", stderr: "", error: "ENOENT" }),
  });
  expect(() => unavailable.get("OPENAI_API_KEY")).toThrow("not available");
  const failedSave = new SystemKeychain({
    platform: "darwin",
    run: () => ({ status: 1, stdout: "", stderr: `failed for ${secret}` }),
  });
  try {
    failedSave.set("OPENAI_API_KEY", secret);
    throw new Error("expected failure");
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    expect(String(error)).not.toContain(secret);
  }
});

test("Linux keychain passes secrets on stdin, never argv", () => {
  const secret = "linux-secret-key";
  const fake = runner((_command, args) => {
    if (args[0] === "lookup") return { status: 0, stdout: `${secret}\n`, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  });
  const keychain = new SystemKeychain({ platform: "linux", run: fake.run });
  expect(keychain.get("ANTHROPIC_API_KEY")).toBe(secret);
  keychain.set("ANTHROPIC_API_KEY", secret);
  expect(fake.calls[1]).toEqual({
    command: "secret-tool",
    args: ["store", "--label", "kern ANTHROPIC_API_KEY", "service", "kern", "account", "ANTHROPIC_API_KEY"],
    input: secret,
  });
  expect(fake.calls[1]?.args.join(" ")).not.toContain(secret);
  const notFound = new SystemKeychain({
    platform: "linux",
    run: () => ({ status: 1, stdout: "", stderr: "" }),
  });
  expect(notFound.get("OPENAI_API_KEY")).toBeUndefined();
  const readFailed = new SystemKeychain({
    platform: "linux",
    run: () => ({ status: 2, stdout: "", stderr: "failed" }),
  });
  expect(() => readFailed.get("OPENAI_API_KEY")).toThrow("could not read API key from libsecret");
});

test("Windows keychain uses encoded PowerShell scripts and stdin for secrets", () => {
  const secret = "windows-secret-key";
  const fake = runner(() => ({ status: 0, stdout: secret, stderr: "" }));
  const keychain = new SystemKeychain({ platform: "win32", run: fake.run });
  expect(keychain.get("OPENAI_API_KEY")).toBe(secret);
  keychain.set("OPENAI_API_KEY", secret);
  const decode = (args: string[]): string => {
    const index = args.indexOf("-EncodedCommand");
    expect(index).toBeGreaterThan(-1);
    return Buffer.from(args[index + 1] ?? "", "base64").toString("utf16le");
  };
  expect(fake.calls[0]?.command).toBe("powershell.exe");
  expect(fake.calls[0]?.input).toBe("kern\nOPENAI_API_KEY\n");
  const getScript = decode(fake.calls[0]?.args ?? []);
  expect(getScript).toContain("CredReadW");
  expect(getScript).toContain("$service + \":\" + $account");
  expect(getScript).not.toContain("\"kern:\"");
  expect(decode(fake.calls[1]?.args ?? [])).toContain("CredWriteW");
  expect(fake.calls[1]?.input).toBe(`kern\nOPENAI_API_KEY\n${secret}`);
  expect(fake.calls[1]?.args.join(" ")).not.toContain(secret);
  expect(fake.calls[1]?.args.join(" ")).not.toContain("-Command");
  const failedGet = new SystemKeychain({
    platform: "win32",
    run: () => ({ status: 1, stdout: "", stderr: "failed" }),
  });
  expect(() => failedGet.get("OPENAI_API_KEY")).toThrow("could not read API key");
});

test("Windows keychain batches lookups in one encoded PowerShell call", () => {
  const accounts = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "EMPTY_KEY"];
  const values = new Map([
    ["OPENAI_API_KEY", "sk-batch-a"],
    ["ANTHROPIC_API_KEY", "sk-batch-b"],
  ]);
  const fake = runner((_command, _args, input) => {
    const lines = (input ?? "").trimEnd().split(/\r?\n/).slice(1);
    const out = lines
      .map((account) => {
        const value = values.get(account);
        return value ? Buffer.from(value, "utf8").toString("base64") : "";
      })
      .join("\n");
    return { status: 0, stdout: out.length > 0 ? `${out}\n` : "", stderr: "" };
  });
  const keychain = new SystemKeychain({ platform: "win32", run: fake.run });
  const got = keychain.getMany([...accounts, "OPENAI_API_KEY"]);
  expect(fake.calls).toHaveLength(1);
  expect(fake.calls[0]?.command).toBe("powershell.exe");
  expect(fake.calls[0]?.input).toBe(`kern\n${accounts.join("\n")}\n`);
  const args = fake.calls[0]?.args ?? [];
  const encoded = args[args.indexOf("-EncodedCommand") + 1] ?? "";
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  expect(script).toContain("ToBase64String");
  expect(script).toContain("CredReadW");
  expect(script).toContain("$service + \":\" + $account");
  expect(args.join(" ")).not.toContain("sk-batch-a");
  expect(got.OPENAI_API_KEY).toBe("sk-batch-a");
  expect(got.ANTHROPIC_API_KEY).toBe("sk-batch-b");
  expect(got.EMPTY_KEY).toBeUndefined();
  expect(Object.hasOwn(got, "EMPTY_KEY")).toBe(false);

  const noCalls = runner(() => {
    throw new Error("should not spawn");
  });
  expect(new SystemKeychain({ platform: "win32", run: noCalls.run }).getMany([])).toEqual({});
  expect(noCalls.calls).toHaveLength(0);

  const failed = new SystemKeychain({
    platform: "win32",
    run: () => ({ status: 1, stdout: "", stderr: "failed" }),
  });
  expect(() => failed.getMany(["OPENAI_API_KEY"])).toThrow("could not read API key");
  const mismatch = new SystemKeychain({
    platform: "win32",
    run: () => ({ status: 0, stdout: "c2stYQ==\n", stderr: "" }),
  });
  expect(() => mismatch.getMany(["OPENAI_API_KEY", "ANTHROPIC_API_KEY"])).toThrow(
    "could not read API key",
  );
  const emptyStdout = new SystemKeychain({
    platform: "win32",
    run: () => ({ status: 0, stdout: "", stderr: "" }),
  });
  expect(() => emptyStdout.getMany(["OPENAI_API_KEY"])).toThrow("could not read API key");
  const invalidBase64 = new SystemKeychain({
    platform: "win32",
    run: () => ({ status: 0, stdout: "not valid!!\n", stderr: "" }),
  });
  expect(() => invalidBase64.getMany(["OPENAI_API_KEY"])).toThrow("could not read API key");
  const nonCanonical = new SystemKeychain({
    platform: "win32",
    run: () => ({ status: 0, stdout: "AB==\n", stderr: "" }),
  });
  expect(() => nonCanonical.getMany(["OPENAI_API_KEY"])).toThrow("could not read API key");

  const customFake = runner((_command, args, input) => {
    if (!input?.startsWith("other\n")) return { status: 0, stdout: "", stderr: "" };
    const index = args.indexOf("-EncodedCommand");
    const script = Buffer.from(args[index + 1] ?? "", "base64").toString("utf16le");
    if (script.includes("ToBase64String")) {
      return {
        status: 0,
        stdout: Buffer.from("sk-custom", "utf8").toString("base64") + "\n",
        stderr: "",
      };
    }
    if (input.endsWith("sk-custom")) return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "sk-custom", stderr: "" };
  });
  const custom = new SystemKeychain({ platform: "win32", run: customFake.run, service: "other" });
  expect(custom.get("OPENAI_API_KEY")).toBe("sk-custom");
  expect(customFake.calls[0]?.input).toBe("other\nOPENAI_API_KEY\n");
  custom.set("OPENAI_API_KEY", "sk-custom");
  expect(customFake.calls[1]?.input).toBe("other\nOPENAI_API_KEY\nsk-custom");
  expect(custom.getMany(["OPENAI_API_KEY"])).toEqual({ OPENAI_API_KEY: "sk-custom" });
  expect(customFake.calls[2]?.input).toBe("other\nOPENAI_API_KEY\n");
});

test("macOS and Linux getMany fall back to per-account lookups", () => {
  const fake = runner((_command, args) => {
    const account =
      args[0] === "find-generic-password"
        ? args[args.indexOf("-a") + 1]
        : args[args.indexOf("account") + 1];
    if (args[0] === "find-generic-password" || args[0] === "lookup") {
      return { status: 0, stdout: account === "OPENAI_API_KEY" ? "sk-one\n" : "", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  });
  const mac = new SystemKeychain({ platform: "darwin", run: fake.run });
  expect(mac.getMany(["OPENAI_API_KEY", "ANTHROPIC_API_KEY"])).toEqual({
    OPENAI_API_KEY: "sk-one",
    ANTHROPIC_API_KEY: undefined,
  });
  expect(JSON.stringify(mac.getMany(["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]))).toContain(
    "OPENAI_API_KEY",
  );
  const linux = new SystemKeychain({
    platform: "linux",
    run: (command, args, input) => {
      if (args[0] === "lookup" && args.includes("OPENAI_API_KEY")) {
        return { status: 0, stdout: "sk-linux\n", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    },
  });
  const values = linux.getMany(["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]);
  expect(values.OPENAI_API_KEY).toBe("sk-linux");
  expect(values.ANTHROPIC_API_KEY).toBeUndefined();
});

test("withKeychainEnv batches missing key lookups with getMany", () => {
  let singleCalls = 0;
  const batchCalls: string[][] = [];
  const fake = {
    get() {
      singleCalls++;
      return undefined;
    },
    set() {},
    getMany(accounts: readonly string[]) {
      batchCalls.push([...accounts]);
      const values: Record<string, string | undefined> = Object.create(null);
      for (const account of accounts) {
        if (account === "ANTHROPIC_API_KEY") values[account] = "  ak-batch  ";
        if (account === "ACME_KEY") values[account] = "ak-acme";
      }
      return values;
    },
  };
  const base = { OPENAI_API_KEY: "env-openai" };
  const custom = {
    acme: { baseUrl: "https://acme.test/v1", apiKeyEnv: "ACME_KEY", defaultModel: "m" },
  };
  const loaded = withKeychainEnv(base, fake, custom);
  expect(singleCalls).toBe(0);
  expect(batchCalls).toHaveLength(1);
  expect(batchCalls[0]).not.toContain("OPENAI_API_KEY");
  expect(batchCalls[0]).toContain("ANTHROPIC_API_KEY");
  expect(batchCalls[0]).toContain("ACME_KEY");
  expect(loaded.env.OPENAI_API_KEY).toBe("env-openai");
  expect(loaded.env.ANTHROPIC_API_KEY).toBe("ak-batch");
  expect(loaded.env.ACME_KEY).toBe("ak-acme");
  expect(loaded.secrets).toEqual(["ak-batch", "ak-acme"]);
  expect(base).toEqual({ OPENAI_API_KEY: "env-openai" });
});

test("SystemKeychain validates accounts and unsupported platforms", () => {
  const keychain = new SystemKeychain({ platform: "darwin", run: () => ({ status: 0, stdout: "", stderr: "" }) });
  expect(() => keychain.get("__proto__")).toThrow("invalid keychain account");
  expect(() => keychain.set("bad-name", "k")).toThrow("invalid keychain account");
  expect(() => keychain.set("OPENAI_API_KEY", "")).toThrow("API key is required");
  const badService = new SystemKeychain({ platform: "darwin", service: "bad; service", run: () => ({ status: 0, stdout: "", stderr: "" }) });
  expect(() => badService.set("OPENAI_API_KEY", "k")).toThrow("invalid keychain service");
  const unsupported = new SystemKeychain({ platform: "aix", run: () => ({ status: 0, stdout: "", stderr: "" }) });
  expect(() => unsupported.get("OPENAI_API_KEY")).toThrow("not supported");
});

test("withKeychainEnv fills missing keys without mutating env and lists key env names", () => {
  const fake = {
    get(account: string) {
      if (account === "ANTHROPIC_API_KEY") return "  ak-keychain  ";
      if (account === "ACME_KEY") return "ak-acme";
      return undefined;
    },
    set() {},
  };
  const base = { OPENAI_API_KEY: "env-openai", EMPTY_KEY: "   " };
  const custom = {
    acme: { baseUrl: "https://acme.test/v1", apiKeyEnv: "ACME_KEY", defaultModel: "m" },
    local: { baseUrl: "http://localhost/v1", defaultModel: "m" },
  };
  const loaded = withKeychainEnv(base, fake, custom);
  expect(loaded.env.OPENAI_API_KEY).toBe("env-openai");
  expect(loaded.env.ANTHROPIC_API_KEY).toBe("ak-keychain");
  expect(loaded.env.ACME_KEY).toBe("ak-acme");
  expect(loaded.secrets).toEqual(["ak-keychain", "ak-acme"]);
  expect(base).toEqual({ OPENAI_API_KEY: "env-openai", EMPTY_KEY: "   " });
  expect(providerKeyEnvNames(custom)).toContain("OPENAI_API_KEY");
  expect(providerKeyEnvNames(custom)).toContain("OPENCODE_GO_API_KEY");
  expect(providerKeyEnvNames(custom)).toContain("ACME_KEY");
  expect(providerKeyEnvNames(custom)).toContain("LOCAL_API_KEY");
});
