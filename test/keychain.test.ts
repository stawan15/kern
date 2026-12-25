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
  expect(fake.calls[0]?.input).toBe("OPENAI_API_KEY\n");
  expect(decode(fake.calls[0]?.args ?? [])).toContain("CredReadW");
  expect(decode(fake.calls[1]?.args ?? [])).toContain("CredWriteW");
  expect(fake.calls[1]?.input).toBe(`OPENAI_API_KEY\n${secret}`);
  expect(fake.calls[1]?.args.join(" ")).not.toContain(secret);
  expect(fake.calls[1]?.args.join(" ")).not.toContain("-Command");
  const failedGet = new SystemKeychain({
    platform: "win32",
    run: () => ({ status: 1, stdout: "", stderr: "failed" }),
  });
  expect(() => failedGet.get("OPENAI_API_KEY")).toThrow("could not read API key");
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
