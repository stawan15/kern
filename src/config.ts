import path from "node:path";
import type { CliOptions } from "./args.ts";
import { ConfigError, resolveProvider, type ResolvedProvider } from "./providers/index.ts";
import { configDir } from "./session.ts";
import type { Mode } from "./types.ts";

export interface RuntimeConfig {
  provider: ResolvedProvider;
  mode: Mode;
  cwd: string;
  configDir: string;
  session?: string;
  continueSession: boolean;
  noSession: boolean;
  noTui: boolean;
  allowSensitive: boolean;
  bashSandbox: boolean;
  maxSteps: number;
  print?: string;
}

export function buildRuntimeConfig(
  options: CliOptions,
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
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

  const provider = resolveProvider({
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    env,
  });

  return {
    provider,
    mode: options.mode,
    cwd: path.resolve(cwd),
    configDir: configDir(env),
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
    maxSteps: maxSteps ?? 40,
    ...(options.print !== undefined ? { print: options.print } : {}),
  };
}
