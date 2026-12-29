import {
  createProvider,
  resolveProviderSwitch,
  type CustomProviderDef,
  type ResolvedProvider,
} from "./providers/index.ts";
import { ConfigError } from "./providers/errors.ts";
import type { Provider } from "./types.ts";
import { sanitizeTerminalText } from "./util/format.ts";

export interface FallbackSpec {
  provider: string;
  model?: string;
}

export interface ResolvedFallback {
  name: string;
  model: string;
  resolved: ResolvedProvider;
  provider: Provider;
}

/** Parses `provider[/model]`; empty/off/none disables fallback. */
export function parseFallbackSpec(raw: string): FallbackSpec | undefined {
  const trimmed = raw.trim();
  if (!trimmed || ["off", "none"].includes(trimmed.toLowerCase())) return undefined;
  const slash = trimmed.indexOf("/");
  const provider = (slash < 0 ? trimmed : trimmed.slice(0, slash)).trim();
  const model = slash < 0 ? undefined : trimmed.slice(slash + 1).trim();
  if (!provider) throw new ConfigError("fallback must be <provider>[/<model>]");
  if (/\s/.test(provider)) throw new ConfigError("fallback provider must not contain spaces");
  if (slash >= 0 && !model) {
    throw new ConfigError("fallback model must not be empty after '/'");
  }
  if (model && /[\x00-\x1f\x7f]/.test(model)) {
    throw new ConfigError("fallback model contains control characters");
  }
  return { provider, ...(model ? { model } : {}) };
}

/** Fallback uses its own provider defaults rather than primary CLI/env overrides. */
export function fallbackEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const copy = { ...env };
  delete copy.KERN_MODEL;
  delete copy.KERN_BASE_URL;
  delete copy.KERN_PROVIDER;
  return copy;
}

export function resolveFallback(
  raw: string,
  opts: {
    env?: Record<string, string | undefined>;
    customProviders?: Record<string, CustomProviderDef>;
    modelOverrides?: Record<string, string>;
  } = {},
): ResolvedFallback | undefined {
  const spec = parseFallbackSpec(raw);
  if (!spec) return undefined;
  const env = fallbackEnv(opts.env ?? process.env);
  const resolved = resolveProviderSwitch({
    name: spec.provider,
    ...(spec.model ? { model: spec.model } : {}),
    env,
    customProviders: opts.customProviders ?? {},
    ...(opts.modelOverrides ? { modelOverrides: opts.modelOverrides } : {}),
  });
  return {
    name: resolved.name,
    model: resolved.model,
    resolved,
    provider: createProvider(resolved),
  };
}

export function formatFallback(fallback: { name: string; model: string }): string {
  return `${fallback.name}/${fallback.model}`;
}

/** Collapses provider error text for one-line fallback warnings/notices. */
export function formatFallbackReason(reason: string): string {
  const clean = sanitizeTerminalText(reason).replace(/\s+/g, " ").trim();
  return clean || "primary provider failed";
}
