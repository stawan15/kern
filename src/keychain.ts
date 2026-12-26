import { spawnSync } from "node:child_process";
import {
  customKeyEnvName,
  isValidEnvVarName,
  PRESETS,
  type CustomProviderDef,
} from "./providers/index.ts";
import { ConfigError } from "./providers/errors.ts";

export interface KeychainBackend {
  get(account: string): string | undefined;
  set(account: string, secret: string): void;
  getMany?(accounts: readonly string[]): Record<string, string | undefined>;
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export type CommandRunner = (command: string, args: string[], input?: string) => CommandResult;

function defaultRunner(command: string, args: string[], input?: string): CommandResult {
  const result = spawnSync(command, args, {
    ...(input !== undefined ? { input } : {}),
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 128 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error?.message ? { error: result.error.message } : {}),
  };
}

function validateAccount(account: string): string {
  if (!isValidEnvVarName(account)) throw new ConfigError("invalid keychain account name");
  return account;
}

function validateService(service: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(service)) throw new ConfigError("invalid keychain service name");
  return service;
}

function powershellArgs(script: string): string[] {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
}

function windowsScript(mode: "get" | "set" | "getMany"): string {
  const type = `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class KernCredential {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;
    public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode, EntryPoint="CredWriteW")]
  private static extern bool CredWrite(ref CREDENTIAL credential, uint flags);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode, EntryPoint="CredReadW")]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll")] private static extern void CredFree(IntPtr buffer);
  public static void Set(string target, string account, string secret) {
    byte[] bytes = Encoding.Unicode.GetBytes(secret);
    IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      CREDENTIAL c = new CREDENTIAL();
      c.Type = 1; c.TargetName = target; c.UserName = account;
      c.CredentialBlobSize = (uint)bytes.Length; c.CredentialBlob = blob; c.Persist = 2;
      if (!CredWrite(ref c, 0)) throw new Exception("CredWrite failed");
    } finally { Marshal.FreeHGlobal(blob); }
  }
  public static string Get(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) return "";
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (c.CredentialBlobSize == 0) return "";
      byte[] bytes = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, bytes, 0, bytes.Length);
      return Encoding.Unicode.GetString(bytes);
    } finally { CredFree(ptr); }
  }
}
'@`;
  if (mode === "get") {
    return `${type}
$service = [Console]::In.ReadLine()
$account = [Console]::In.ReadLine()
if (-not $service -or -not $account) { exit 2 }
[Console]::Out.Write([KernCredential]::Get($service + ":" + $account))`;
  }
  if (mode === "getMany") {
    return `${type}
$service = [Console]::In.ReadLine()
$accounts = New-Object System.Collections.Generic.List[string]
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Length -gt 0) { $accounts.Add($line) }
}
foreach ($account in $accounts) {
  $value = [KernCredential]::Get($service + ":" + $account)
  [Console]::Out.WriteLine([System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($value)))
}`;
  }
  return `${type}
$service = [Console]::In.ReadLine()
$account = [Console]::In.ReadLine()
$secret = [Console]::In.ReadToEnd()
if (-not $service -or -not $account -or -not $secret) { exit 2 }
[KernCredential]::Set($service + ":" + $account, $account, $secret)`;
}

/** OS keychain backed by macOS security, Linux libsecret, or Windows Credential Manager. */
export class SystemKeychain implements KeychainBackend {
  private readonly run: CommandRunner;
  private readonly platform: NodeJS.Platform;
  readonly service: string;

  constructor(opts: { platform?: NodeJS.Platform; run?: CommandRunner; service?: string } = {}) {
    this.run = opts.run ?? defaultRunner;
    this.platform = opts.platform ?? process.platform;
    this.service = opts.service ?? "kern";
  }

  private readResult(result: CommandResult, label: string): string | undefined {
    if (result.error || result.status === null) {
      throw new ConfigError(`${label} command is not available`);
    }
    if (result.status === 0) {
      const value = result.stdout.replace(/\r?\n$/, "");
      return value.length > 0 ? value : undefined;
    }
    const notFound =
      (this.platform === "darwin" && result.status === 44) ||
      (this.platform === "linux" && result.status === 1);
    if (notFound) return undefined;
    throw new ConfigError(`could not read API key from ${label}`);
  }

  private saveResult(result: CommandResult, label: string): void {
    if (result.error || result.status === null) {
      throw new ConfigError(`${label} command is not available`);
    }
    if (result.status !== 0) throw new ConfigError(`could not save API key to ${label}`);
  }

  get(account: string): string | undefined {
    const name = validateAccount(account);
    const service = validateService(this.service);
    if (this.platform === "darwin") {
      return this.readResult(
        this.run("security", [
          "find-generic-password",
          "-s",
          service,
          "-a",
          name,
          "-w",
        ]),
        "macOS keychain",
      );
    }
    if (this.platform === "linux") {
      return this.readResult(
        this.run("secret-tool", ["lookup", "service", service, "account", name]),
        "libsecret",
      );
    }
    if (this.platform === "win32") {
      return this.readResult(
        this.run("powershell.exe", powershellArgs(windowsScript("get")), `${service}\n${name}\n`),
        "Windows Credential Manager",
      );
    }
    throw new ConfigError(`OS keychain is not supported on ${this.platform}`);
  }

  getMany(accounts: readonly string[]): Record<string, string | undefined> {
    const service = validateService(this.service);
    const names = [...new Set(accounts)].map(validateAccount);
    const values: Record<string, string | undefined> = Object.create(null);
    if (names.length === 0) return values;
    if (this.platform === "win32") {
      const result = this.run(
        "powershell.exe",
        powershellArgs(windowsScript("getMany")),
        `${service}\n${names.join("\n")}\n`,
      );
      if (result.error || result.status === null) {
        throw new ConfigError("Windows Credential Manager command is not available");
      }
      if (result.status !== 0 || result.stdout.length === 0) {
        throw new ConfigError("could not read API key from Windows Credential Manager");
      }
      const lines = result.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
      if (lines.length !== names.length) {
        throw new ConfigError("could not read API key from Windows Credential Manager");
      }
      for (let index = 0; index < names.length; index++) {
        const name = names[index]!;
        const line = lines[index] ?? "";
        if (!line) continue;
        if (line.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(line)) {
          throw new ConfigError("could not read API key from Windows Credential Manager");
        }
        const decoded = Buffer.from(line, "base64");
        if (decoded.toString("base64") !== line) {
          throw new ConfigError("could not read API key from Windows Credential Manager");
        }
        const value = decoded.toString("utf8");
        if (value.length > 0) values[name] = value;
      }
      return values;
    }
    for (const name of names) values[name] = this.get(name);
    return values;
  }

  set(account: string, secret: string): void {
    const name = validateAccount(account);
    const service = validateService(this.service);
    if (!secret) throw new ConfigError("API key is required");
    if (this.platform === "darwin") {
      const hex = Buffer.from(secret, "utf8").toString("hex");
      this.saveResult(
        this.run(
          "security",
          ["-i"],
          `add-generic-password -U -s ${service} -a ${name} -X ${hex}\n`,
        ),
        "macOS keychain",
      );
      return;
    }
    if (this.platform === "linux") {
      this.saveResult(
        this.run(
          "secret-tool",
          ["store", "--label", `kern ${name}`, "service", service, "account", name],
          secret,
        ),
        "libsecret",
      );
      return;
    }
    if (this.platform === "win32") {
      this.saveResult(
        this.run(
          "powershell.exe",
          powershellArgs(windowsScript("set")),
          `${service}\n${name}\n${secret}`,
        ),
        "Windows Credential Manager",
      );
      return;
    }
    throw new ConfigError(`OS keychain is not supported on ${this.platform}`);
  }
}

/** All environment variable names that can hold a provider key. */
export function providerKeyEnvNames(
  customProviders: Record<string, CustomProviderDef> = {},
): string[] {
  const names = new Set<string>();
  for (const preset of Object.values(PRESETS)) {
    if (preset.apiKeyEnv) names.add(preset.apiKeyEnv);
    for (const fallback of preset.apiKeyEnvFallbacks ?? []) names.add(fallback);
  }
  for (const [name, def] of Object.entries(customProviders)) {
    names.add(def.apiKeyEnv ?? customKeyEnvName(name));
  }
  return [...names];
}

/** Builds a process-like env with opt-in OS keychain fallbacks (never mutates baseEnv). */
export function withKeychainEnv(
  baseEnv: Record<string, string | undefined>,
  keychain: KeychainBackend,
  customProviders: Record<string, CustomProviderDef> = {},
): { env: Record<string, string | undefined>; secrets: string[] } {
  const env = { ...baseEnv };
  const secrets: string[] = [];
  const missing = providerKeyEnvNames(customProviders).filter((name) => {
    const existing = env[name];
    return !(typeof existing === "string" && existing.trim().length > 0);
  });
  let fetched: Record<string, string | undefined> | undefined;
  if (missing.length > 0 && typeof keychain.getMany === "function") {
    fetched = keychain.getMany(missing);
  }
  for (const name of missing) {
    const raw =
      fetched !== undefined
        ? Object.hasOwn(fetched, name)
          ? fetched[name]
          : undefined
        : keychain.get(name);
    const value = raw?.trim();
    if (!value) continue;
    env[name] = value;
    if (!secrets.includes(value)) secrets.push(value);
  }
  return { env, secrets };
}
