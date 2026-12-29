import path from "node:path";
import type { CliOptions } from "./args.ts";
import {
  ConfigError,
  loadCustomProviders,
  PRESETS,
  resolveProvider,
  type CustomProviderDef,
  type ResolvedProvider,
} from "./providers/index.ts";
import { loadPreferences } from "./preferences.ts";
import { configDir } from "./session.ts";
import { resolveBrainConfig, type BrainConfig } from "./brain.ts";
import type { Effort, Mode } from "./types.ts";
import { parseEffort } from "./util/effort.ts";
import { resolveFallback, type ResolvedFallback } from "./fallback.ts";

export interface RuntimeConfig {
  provider: ResolvedProvider;
  /** True for an interactive TUI started without a usable provider key. */
  needsProviderSetup: boolean;
  /** Provider explicitly requested via --provider or KERN_PROVIDER (trimmed). */
  requestedProvider?: string;
  /** Startup --model override held until the first successful setup connect. */
  pendingModel?: string;
  /** Saved non-secret model overrides from config.json. */
  modelOverrides: Record<string, string>;
  customProviders: Record<string, CustomProviderDef>;
  fallback?: ResolvedFallback;
  baseUrl?: string;
  mode: Mode;
  effort?: Effort;
  usage: boolean;
  /** Opt-in Second Brain client config (undefined = disabled). */
  brain?: BrainConfig;
  cwd: string;
  configDir: string;
  session?: string;
  continueSession: boolean;
  noSession: boolean;
  noTui: boolean;
  allowSensitive: boolean;
  bashSandbox: boolean;
  autoCompact: boolean;
  /** Opt-in startup self-update (config autoUpdate or KERN_AUTO_UPDATE override). */
  autoUpdate: boolean;
  maxSteps: number;
  print?: string;
}

export interface RuntimeConfigOptions {
  /** Let an interactive TUI start unconfigured and connect from the provider menu. */
  allowUnconfigured?: boolean;
}

function isMissingProviderSetupError(error: unknown): boolean {
  if (!(error instanceof ConfigError)) return false;
  return (
    /^no provider configured/.test(error.message) ||
    /^missing .+ for provider "/.test(error.message) ||
    /^no model selected for provider "/.test(error.message)
  );
}

/** Parses the KERN_AUTO_UPDATE env override (undefined when unset). */
export function autoUpdateEnvOverride(
  env: Record<string, string | undefined>,
): boolean | undefined {
  const raw = env.KERN_AUTO_UPDATE;
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(value)) return true;
  if (["0", "false", "off", "no"].includes(value)) return false;
  throw new ConfigError("KERN_AUTO_UPDATE must be 1/0/true/false/on/off");
}

function unconfiguredPlaceholder(): ResolvedProvider {
  const preset = PRESETS.openai!;
  return {
    name: preset.id,
    protocol: preset.protocol,
    baseUrl: preset.baseUrl,
    apiKey: "",
    model: "not-connected",
    effortFormat: preset.protocol,
  };
}

export function buildRuntimeConfig(
  options: CliOptions,
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
  configOptions: RuntimeConfigOptions = {},
): RuntimeConfig {
  if (options.continueSession && options.session) {
    throw new ConfigError("--continue and --session cannot be combined");
  }
  if (options.noSession && (options.continueSession || options.session)) {
    throw new ConfigError("--no-session cannot be combined with --continue or --session");
  }

  let maxSteps = options.maxSteps;
  if (maxSteps === undefined && env.KERN_MAX_STEPS) {
    const parsed = Number(env.KERN_MAX_STEPS);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
      throw new ConfigError("KERN_MAX_STEPS must be an integer between 1 and 500");
    }
    maxSteps = parsed;
  }

  const resolvedConfigDir = configDir(env);
  const customProviders = loadCustomProviders(resolvedConfigDir);
  const preferences = loadPreferences(resolvedConfigDir);
  const modelOverrides = preferences.modelOverrides;
  const autoUpdate = autoUpdateEnvOverride(env) ?? preferences.autoUpdate === true;
  const requestedProvider = (options.provider ?? env.KERN_PROVIDER ?? "").trim();
  let provider: ResolvedProvider;
  let needsProviderSetup = false;
  try {
    provider = resolveProvider({
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      env,
      customProviders,
      modelOverrides,
    });
  } catch (error) {
    if (!configOptions.allowUnconfigured || !isMissingProviderSetupError(error)) throw error;
    provider = unconfiguredPlaceholder();
    needsProviderSetup = true;
  }

  const fallbackInput = options.fallback ?? env.KERN_FALLBACK;
  let fallback: ResolvedFallback | undefined;
  if (fallbackInput !== undefined) {
    try {
      fallback = resolveFallback(fallbackInput, {
        env,
        customProviders,
        modelOverrides,
      });
    } catch (error) {
      if (error instanceof ConfigError) throw new ConfigError(`fallback: ${error.message}`);
      throw error;
    }
    if (
      fallback &&
      !needsProviderSetup &&
      fallback.name === provider.name &&
      fallback.model === provider.model
    ) {
      throw new ConfigError(
        `fallback matches active provider/model ${fallback.name}/${fallback.model}`,
      );
    }
  }

  let effort: Effort | undefined;
  const effortInput = options.effort !== undefined
    ? (options.effort === "off" ? "" : options.effort)
    : env.KERN_EFFORT;
  if (effortInput !== undefined) {
    const parsed = parseEffort(effortInput);
    if (parsed === undefined) {
      throw new ConfigError(`KERN_EFFORT must be low, medium, high or off (got "${effortInput}")`);
    }
    if (parsed !== "off") effort = parsed;
  }

  const pendingModel = needsProviderSetup ? options.model?.trim() : undefined;
  const brain = resolveBrainConfig(options, env);
  return {
    provider,
    needsProviderSetup,
    ...(requestedProvider ? { requestedProvider } : {}),
    ...(pendingModel ? { pendingModel } : {}),
    modelOverrides,
    customProviders,
    ...(fallback ? { fallback } : {}),
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    mode: options.mode,
    ...(effort ? { effort } : {}),
    usage: !(
      options.noUsage ||
      env.KERN_USAGE === "0" ||
      env.KERN_USAGE?.toLowerCase() === "false"
    ),
    ...(brain ? { brain } : {}),
    cwd: path.resolve(cwd),
    configDir: resolvedConfigDir,
    ...(options.session ? { session: options.session } : {}),
    continueSession: options.continueSession,
    noSession: options.noSession,
    noTui: options.noTui,
    allowSensitive:
      options.allowSensitive ||
      env.KERN_ALLOW_SENSITIVE === "1" ||
      env.KERN_ALLOW_SENSITIVE?.toLowerCase() === "true",
    bashSandbox:
      options.bashSandbox ??
      (env.KERN_BASH_SANDBOX === "1" || env.KERN_BASH_SANDBOX?.toLowerCase() === "true"),
    autoCompact: !(env.KERN_AUTO_COMPACT === "0" || env.KERN_AUTO_COMPACT?.toLowerCase() === "false"),
    autoUpdate,
    maxSteps: maxSteps ?? 100,
    ...(options.print !== undefined ? { print: options.print } : {}),
  };
}
