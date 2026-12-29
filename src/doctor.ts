import fs from "node:fs/promises";
import path from "node:path";
import type { CliOptions } from "./args.ts";
import { createBrainClient, loadBrainPin, resolveBrainConfig } from "./brain.ts";
import { SystemKeychain, withKeychainEnv, type KeychainBackend } from "./keychain.ts";
import { listProviderModels } from "./models.ts";
import { loadPreferences } from "./preferences.ts";
import {
  customProviderSecrets,
  loadCustomProviders,
  resolveProvider,
} from "./providers/index.ts";
import { configDir, redactString, secretsFromEnv } from "./session.ts";
import { redactSecrets, sanitizeTerminalText } from "./util/format.ts";

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  status: DoctorStatus;
  label: string;
  detail: string;
}

export interface DoctorOptions {
  options: CliOptions;
  env?: Record<string, string | undefined>;
  cwd?: string;
  fetchImpl?: typeof fetch;
  keychain?: KeychainBackend;
}

async function checkPermissions(
  label: string,
  filePath: string,
  expectedMode: number,
): Promise<DoctorCheck> {
  if (process.platform === "win32") {
    return { status: "ok", label, detail: `${filePath} (permissions not enforced on Windows)` };
  }
  try {
    const stat = await fs.stat(filePath);
    const mode = stat.mode & 0o777;
    if ((mode & ~expectedMode) !== 0) {
      return {
        status: "warn",
        label,
        detail: `${filePath} has mode ${mode.toString(8)} (recommended ${expectedMode.toString(8)})`,
      };
    }
    return { status: "ok", label, detail: filePath };
  } catch {
    return { status: "warn", label, detail: `${filePath} does not exist yet` };
  }
}

export async function collectDoctorChecks(opts: DoctorOptions): Promise<DoctorCheck[]> {
  const env = opts.env ?? process.env;
  const checks: DoctorCheck[] = [];
  const dir = configDir(env);

  // Config directory permissions.
  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) {
      checks.push({ status: "fail", label: "config dir", detail: `${dir} is not a directory` });
    } else if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      checks.push({
        status: "warn",
        label: "config dir",
        detail: `${dir} has mode ${(stat.mode & 0o777).toString(8)} (recommended 700)`,
      });
    } else {
      checks.push({ status: "ok", label: "config dir", detail: dir });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      checks.push({ status: "ok", label: "config dir", detail: `${dir} (not created yet)` });
    } else {
      checks.push({
        status: "warn",
        label: "config dir",
        detail: `${dir} (${error instanceof Error ? error.message : String(error)})`,
      });
    }
  }

  // Custom providers config.
  let customProviders: ReturnType<typeof loadCustomProviders> = Object.create(null);
  try {
    customProviders = loadCustomProviders(dir);
    const names = Object.keys(customProviders);
    checks.push({
      status: "ok",
      label: "providers.json",
      detail: names.length > 0 ? `${names.length} custom provider(s): ${names.join(", ")}` : "none configured",
    });
    const providersFile = path.join(dir, "providers.json");
    try {
      await fs.access(providersFile);
      const permissions = await checkPermissions("providers.json permissions", providersFile, 0o600);
      checks.push(permissions);
    } catch {
      // no providers file; nothing to check
    }
  } catch (error) {
    checks.push({
      status: "fail",
      label: "providers.json",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  // Preferences config.
  let modelOverrides: Record<string, string> = {};
  try {
    modelOverrides = loadPreferences(dir).modelOverrides;
    const count = Object.keys(modelOverrides).length;
    checks.push({
      status: "ok",
      label: "config.json",
      detail: count > 0 ? `${count} saved model override(s)` : "no saved model overrides",
    });
    const configFile = path.join(dir, "config.json");
    try {
      await fs.access(configFile);
      const permissions = await checkPermissions("config.json permissions", configFile, 0o600);
      checks.push(permissions);
    } catch {
      // no config file; nothing to check
    }
  } catch (error) {
    checks.push({
      status: "fail",
      label: "config.json",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  // Optional OS keychain opt-in: load missing provider keys into an effective env.
  const keychainEnabled =
    opts.options.keychain ??
    (env.KERN_KEYCHAIN === "1" || env.KERN_KEYCHAIN?.toLowerCase() === "true");
  let effectiveEnv = env;
  let keychainSecrets: string[] = [];
  if (!keychainEnabled) {
    checks.push({
      status: "ok",
      label: "keychain",
      detail: "disabled (opt-in with --keychain or KERN_KEYCHAIN=1)",
    });
  } else {
    const binary =
      process.platform === "darwin"
        ? "security"
        : process.platform === "linux"
          ? "secret-tool"
          : process.platform === "win32"
            ? "powershell.exe"
            : undefined;
    const found = binary && typeof Bun.which === "function" ? Bun.which(binary) : null;
    if (!opts.keychain && !found) {
      checks.push({
        status: "warn",
        label: "keychain",
        detail: binary
          ? `enabled · ${binary} not found`
          : `enabled · OS keychain not supported on ${process.platform}`,
      });
    } else {
      const backend = opts.keychain ?? new SystemKeychain({ platform: process.platform });
      try {
        const loaded = withKeychainEnv(env, backend, customProviders);
        effectiveEnv = loaded.env;
        keychainSecrets = loaded.secrets;
        checks.push({
          status: "ok",
          label: "keychain",
          detail: `enabled · ${opts.keychain ? "OS keychain backend" : `${binary} available`}${
            keychainSecrets.length > 0
              ? ` · loaded ${keychainSecrets.length} key(s)`
              : " · no keys found"
          }`,
        });
      } catch (error) {
        checks.push({
          status: "fail",
          label: "keychain",
          detail: `enabled · lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }

  // Provider resolution and model-list check.
  let resolved: ReturnType<typeof resolveProvider> | undefined;
  try {
    resolved = resolveProvider({
      ...(opts.options.provider ? { provider: opts.options.provider } : {}),
      ...(opts.options.model ? { model: opts.options.model } : {}),
      ...(opts.options.baseUrl ? { baseUrl: opts.options.baseUrl } : {}),
      env: effectiveEnv,
      customProviders,
      modelOverrides,
    });
    checks.push({
      status: "ok",
      label: "provider",
      detail: `${resolved.name} · ${resolved.protocol} · ${resolved.baseUrl} · model ${resolved.model} · ${
        resolved.apiKey ? "API key loaded" : "keyless"
      }`,
    });
  } catch (error) {
    checks.push({
      status: "fail",
      label: "provider",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  if (resolved) {
    try {
      const models = await listProviderModels({
        provider: resolved.name,
        protocol: resolved.protocol,
        baseUrl: resolved.baseUrl,
        ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
        timeoutMs: 5_000,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      const listed = models.models.includes(resolved.model);
      checks.push({
        status: listed ? "ok" : "warn",
        label: "model list",
        detail: `${models.total} chat model(s) fetched${
          models.truncated ? ` (first ${models.models.length} shown)` : ""
        } · selected model ${
          listed
            ? "listed"
            : models.truncated
              ? `not in first ${models.models.length} fetched models (list truncated)`
              : "not listed"
        }`,
      });
    } catch (error) {
      checks.push({
        status: "warn",
        label: "model list",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Opt-in Second Brain connectivity (only reported when enabled).
  let brainPinValue = "";
  try {
    const brainCfg = resolveBrainConfig(opts.options, env);
    if (brainCfg) {
      brainPinValue = await loadBrainPin(brainCfg);
      const pinAvailable = Boolean(brainPinValue);
      try {
        await fs.access(brainCfg.pinFile);
        checks.push(await checkPermissions("brain PIN permissions", brainCfg.pinFile, 0o600));
      } catch {
        // no PIN file; env PIN or missing PIN is reported below
      }
      const clientCfg = pinAvailable ? { ...brainCfg, pin: brainPinValue } : brainCfg;
      try {
        const health = await createBrainClient(clientCfg, opts.fetchImpl ?? fetch).health();
        checks.push({
          status: pinAvailable ? "ok" : "warn",
          label: "brain",
          detail: `enabled · ${brainCfg.url} · reachable${health.version ? ` · v${health.version}` : ""}${
            pinAvailable ? "" : " · PIN missing"
          }`,
        });
      } catch (error) {
        checks.push({
          status: "warn",
          label: "brain",
          detail: `enabled · ${brainCfg.url} · ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  } catch (error) {
    checks.push({
      status: "fail",
      label: "brain",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  // Sandbox availability.
  if (process.platform === "darwin" || process.platform === "linux") {
    const binary = process.platform === "darwin" ? "sandbox-exec" : "bwrap";
    const found = typeof Bun.which === "function" ? Bun.which(binary) : null;
    checks.push({
      status: found ? "ok" : "warn",
      label: "sandbox",
      detail: found
        ? `${binary} available (${found})${opts.options.bashSandbox ? " · sandbox default on" : ""}`
        : `${binary} not found (--bash-sandbox unavailable)`,
    });
  } else {
    checks.push({
      status: "warn",
      label: "sandbox",
      detail: `no bash sandbox implementation on ${process.platform}`,
    });
  }

  // Redaction self-test and secret tracking.
  const probe = "kern-doctor-redaction-probe";
  const redacted = redactString(`prefix ${probe} suffix`, [probe]);
  const redactionWorks = redacted.includes("[REDACTED]") && !redacted.includes(probe);
  const envSecrets = secretsFromEnv(effectiveEnv);
  const customSecrets = customProviderSecrets(customProviders, effectiveEnv);
  const brainPinExtra = brainPinValue && !envSecrets.includes(brainPinValue) ? 1 : 0;
  const secretCount = envSecrets.length + customSecrets.length + brainPinExtra;
  checks.push({
    status: redactionWorks ? "ok" : "fail",
    label: "redaction",
    detail: redactionWorks
      ? `session redaction active · ${secretCount} provider secret value(s) tracked`
      : "session redaction self-test failed",
  });

  const secretValues = [
    ...envSecrets,
    ...customSecrets,
    ...keychainSecrets,
    ...(resolved?.apiKey ? [resolved.apiKey] : []),
    ...(brainPinValue ? [brainPinValue] : []),
  ];
  const clean = (value: string) =>
    redactSecrets(sanitizeTerminalText(value), secretValues)
      .replace(/[\r\n\t]+/g, " ")
      .trim();
  return checks.map((check) => ({
    status: check.status,
    label: clean(check.label),
    detail: clean(check.detail),
  }));
}

export function formatDoctorReport(checks: readonly DoctorCheck[]): string {
  const clean = (value: string) =>
    sanitizeTerminalText(value).replace(/[\r\n\t]+/g, " ").trim();
  const lines = checks.map((check) => {
    const tag = check.status.padEnd(4, " ");
    return `${tag} ${clean(check.label)}: ${clean(check.detail)}`;
  });
  const failures = checks.filter((check) => check.status === "fail").length;
  const warnings = checks.filter((check) => check.status === "warn").length;
  lines.push("");
  lines.push(
    failures > 0
      ? `doctor found ${failures} failure(s)${warnings ? ` and ${warnings} warning(s)` : ""}`
      : warnings > 0
        ? `doctor passed with ${warnings} warning(s)`
        : "doctor passed",
  );
  return lines.join("\n") + "\n";
}

export async function runDoctor(
  opts: DoctorOptions & { out?: { write(s: string): unknown } },
): Promise<number> {
  const checks = await collectDoctorChecks(opts);
  const report = formatDoctorReport(checks);
  (opts.out ?? process.stdout).write(report);
  return checks.some((check) => check.status === "fail") ? 1 : 0;
}
