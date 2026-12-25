import fs from "node:fs";
import path from "node:path";
import type { Provider } from "../types.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { ConfigError } from "./errors.ts";
import { OpenAIProvider } from "./openai.ts";

export type Protocol = "openai" | "anthropic";
export type EffortFormat = "openai" | "anthropic" | "none";

export interface ProviderPreset {
  id: string;
  protocol: Protocol;
  baseUrl: string;
  apiKeyEnv?: string;
  apiKeyEnvFallbacks?: string[];
  defaultModel: string;
  keyless?: boolean;
  requiresBaseUrl?: boolean;
  /** Header that receives the stable conversation id (ChatRequest.sessionId). */
  sessionHeader?: string;
}

export interface CustomProviderDef {
  protocol?: Protocol;
  baseUrl: string;
  apiKeyEnv?: string;
  defaultModel?: string;
  sessionHeader?: string;
  /** Override the effort mapping; "none" disables effort fields for this endpoint. */
  effort?: EffortFormat;
}

export interface ProviderChoice {
  name: string;
  protocol: Protocol;
  defaultModel: string;
  available: boolean;
  custom: boolean;
  /** Environment variable that holds this provider's key (for session-only key entry). */
  apiKeyEnv?: string;
  keyless?: boolean;
  /** True when the provider needs --base-url/KERN_BASE_URL before it can be used. */
  needsBaseUrl?: boolean;
}

export const PRESETS: Record<string, ProviderPreset> = {
  openai: {
    id: "openai",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModel: "gpt-5.4-mini",
  },
  anthropic: {
    id: "anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    defaultModel: "claude-sonnet-4-5",
  },
  "opencode-go": {
    id: "opencode-go",
    protocol: "openai",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    apiKeyEnv: "OPENCODE_API_KEY",
    apiKeyEnvFallbacks: ["OPENCODE_GO_API_KEY"],
    defaultModel: "deepseek-v4.1-flash",
    sessionHeader: "x-opencode-session",
  },
  openrouter: {
    id: "openrouter",
    protocol: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
    defaultModel: "openai/gpt-5.4-mini",
  },
  groq: {
    id: "groq",
    protocol: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    apiKeyEnv: "GROQ_API_KEY",
    defaultModel: "openai/gpt-oss-120b",
  },
  deepseek: {
    id: "deepseek",
    protocol: "openai",
    baseUrl: "https://api.deepseek.com",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    defaultModel: "deepseek-chat",
  },
  xai: {
    id: "xai",
    protocol: "openai",
    baseUrl: "https://api.x.ai/v1",
    apiKeyEnv: "XAI_API_KEY",
    defaultModel: "grok-4",
  },
  mistral: {
    id: "mistral",
    protocol: "openai",
    baseUrl: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    defaultModel: "mistral-large-latest",
  },
  gemini: {
    id: "gemini",
    protocol: "openai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKeyEnv: "GEMINI_API_KEY",
    defaultModel: "gemini-2.5-flash",
  },
  moonshot: {
    id: "moonshot",
    protocol: "openai",
    baseUrl: "https://api.moonshot.ai/v1",
    apiKeyEnv: "MOONSHOT_API_KEY",
    defaultModel: "kimi-k2.5",
  },
  zai: {
    id: "zai",
    protocol: "openai",
    baseUrl: "https://api.z.ai/api/paas/v4",
    apiKeyEnv: "ZAI_API_KEY",
    defaultModel: "glm-4.6",
  },
  minimax: {
    id: "minimax",
    protocol: "openai",
    baseUrl: "https://api.minimax.io/v1",
    apiKeyEnv: "MINIMAX_API_KEY",
    defaultModel: "MiniMax-M2",
  },
  together: {
    id: "together",
    protocol: "openai",
    baseUrl: "https://api.together.xyz/v1",
    apiKeyEnv: "TOGETHER_API_KEY",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
  },
  fireworks: {
    id: "fireworks",
    protocol: "openai",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    apiKeyEnv: "FIREWORKS_API_KEY",
    defaultModel: "accounts/fireworks/models/llama-v3p3-70b-instruct",
  },
  cerebras: {
    id: "cerebras",
    protocol: "openai",
    baseUrl: "https://api.cerebras.ai/v1",
    apiKeyEnv: "CEREBRAS_API_KEY",
    defaultModel: "llama-3.3-70b",
  },
  perplexity: {
    id: "perplexity",
    protocol: "openai",
    baseUrl: "https://api.perplexity.ai",
    apiKeyEnv: "PERPLEXITY_API_KEY",
    defaultModel: "sonar",
  },
  dashscope: {
    id: "dashscope",
    protocol: "openai",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: "DASHSCOPE_API_KEY",
    defaultModel: "qwen3-coder-plus",
  },
  ollama: {
    id: "ollama",
    protocol: "openai",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "qwen3-coder",
    keyless: true,
  },
  lmstudio: {
    id: "lmstudio",
    protocol: "openai",
    baseUrl: "http://localhost:1234/v1",
    defaultModel: "local-model",
    keyless: true,
  },
  custom: {
    id: "custom",
    protocol: "openai",
    baseUrl: "",
    apiKeyEnv: "KERN_API_KEY",
    defaultModel: "",
    keyless: true,
    requiresBaseUrl: true,
  },
};

const AUTO_ORDER = [
  "openai",
  "anthropic",
  "openrouter",
  "groq",
  "deepseek",
  "xai",
  "mistral",
  "gemini",
  "opencode-go",
  "moonshot",
  "zai",
  "minimax",
  "together",
  "fireworks",
  "cerebras",
  "perplexity",
  "dashscope",
];

export interface ResolveOptions {
  provider?: string;
  model?: string;
  baseUrl?: string;
  env?: Record<string, string | undefined>;
  customProviders?: Record<string, CustomProviderDef>;
  modelOverrides?: Record<string, string>;
}

export interface ResolvedProvider {
  name: string;
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  effortFormat: EffortFormat;
  sessionHeader?: string;
}

const CUSTOM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/** Valid, non-prototype-polluting environment variable name. */
export function isValidEnvVarName(name: string): boolean {
  return ENV_NAME.test(name) && !RESERVED_ENV_NAMES.has(name);
}
const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CUSTOM_FIELDS = new Set([
  "protocol",
  "baseUrl",
  "apiKeyEnv",
  "defaultModel",
  "sessionHeader",
  "effort",
]);

function envValue(
  env: Record<string, string | undefined>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(env, key)) return undefined;
  const value = env[key];
  return typeof value === "string" ? value : undefined;
}

export function customKeyEnvName(name: string): string {
  const normalized = name
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  if (!normalized) return "CUSTOM_API_KEY";
  return normalized.endsWith("_API") ? `${normalized}_KEY` : `${normalized}_API_KEY`;
}

export function customProvidersPath(configDir: string): string {
  return path.join(configDir, "providers.json");
}

/** Validates an HTTP(S) base URL without embedded credentials. */
export function normalizeBaseUrl(value: string, label = "base URL"): string {
  const trimmed = value.trim();
  if (!trimmed) throw new ConfigError(`${label} is required`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConfigError(`${label} must be a valid http:// or https:// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${label} must start with http:// or https://`);
  }
  if (!parsed.hostname) throw new ConfigError(`${label} must include a hostname`);
  if (parsed.username || parsed.password) {
    throw new ConfigError(`${label} must not include credentials; use apiKeyEnv for the API key`);
  }
  return trimmed;
}

/** Validates/normalizes one custom provider definition (shared by file loader and menu). */
export function isBuiltInProviderName(name: string): boolean {
  return Object.hasOwn(PRESETS, name);
}

function normalizeCustomProvider(name: string, raw: unknown): CustomProviderDef {
  if (!CUSTOM_NAME.test(name)) {
    throw new ConfigError(`providers file: invalid provider name "${name}"`);
  }
  if (isBuiltInProviderName(name)) {
    throw new ConfigError(`providers file: "${name}" is a built-in provider name`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError(`providers file: provider "${name}" must be an object`);
  }
  const value = raw as Record<string, unknown>;
  const own = (key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);
  const unknown = Object.keys(value).filter((key) => !CUSTOM_FIELDS.has(key));
  if (unknown.length > 0) {
    const keyHint = unknown.some((key) => /^(?:apiKey|key|token|secret)$/i.test(key))
      ? " (API keys must come from environment variables via apiKeyEnv)"
      : "";
    throw new ConfigError(
      `providers file: provider "${name}" has unknown field(s): ${unknown.join(", ")}${keyHint}`,
    );
  }
  const rawProtocol = own("protocol");
  const protocol = rawProtocol === undefined ? "openai" : rawProtocol;
  if (protocol !== "openai" && protocol !== "anthropic") {
    throw new ConfigError(`providers file: provider "${name}" protocol must be "openai" or "anthropic"`);
  }
  const rawBaseUrl = own("baseUrl");
  if (typeof rawBaseUrl !== "string") {
    throw new ConfigError(`providers file: provider "${name}" needs a non-empty string "baseUrl"`);
  }
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(rawBaseUrl, "baseUrl");
  } catch (error) {
    throw new ConfigError(
      `providers file: provider "${name}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const def: CustomProviderDef = {
    protocol,
    baseUrl,
  };
  const rawApiKeyEnv = own("apiKeyEnv");
  if (rawApiKeyEnv !== undefined) {
    if (typeof rawApiKeyEnv !== "string" || !isValidEnvVarName(rawApiKeyEnv)) {
      throw new ConfigError(`providers file: provider "${name}" apiKeyEnv must be a valid env variable name`);
    }
    def.apiKeyEnv = rawApiKeyEnv;
  }
  const rawDefaultModel = own("defaultModel");
  if (rawDefaultModel !== undefined) {
    if (typeof rawDefaultModel !== "string") {
      throw new ConfigError(`providers file: provider "${name}" defaultModel must be a string`);
    }
    const model = rawDefaultModel.trim();
    if (model.length > 256) {
      throw new ConfigError(`providers file: provider "${name}" defaultModel is too long (limit 256)`);
    }
    if (/[\x00-\x1f\x7f]/.test(model)) {
      throw new ConfigError(`providers file: provider "${name}" defaultModel contains control characters`);
    }
    def.defaultModel = model;
  }
  const rawSessionHeader = own("sessionHeader");
  if (rawSessionHeader !== undefined) {
    if (typeof rawSessionHeader !== "string" || !HTTP_HEADER_NAME.test(rawSessionHeader)) {
      throw new ConfigError(`providers file: provider "${name}" sessionHeader must be a valid HTTP header name`);
    }
    def.sessionHeader = rawSessionHeader;
  }
  const rawEffort = own("effort");
  if (rawEffort !== undefined) {
    if (rawEffort !== "openai" && rawEffort !== "anthropic" && rawEffort !== "none") {
      throw new ConfigError(`providers file: provider "${name}" effort must be "openai", "anthropic" or "none"`);
    }
    if (rawEffort !== "none" && rawEffort !== protocol) {
      throw new ConfigError(`providers file: provider "${name}" effort must match protocol "${protocol}" or be "none"`);
    }
    def.effort = rawEffort;
  }
  return def;
}

/** Loads optional user-defined provider definitions from providers.json. */
export function loadCustomProviders(configDir: string): Record<string, CustomProviderDef> {
  const file = customProvidersPath(configDir);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return Object.create(null) as Record<string, CustomProviderDef>;
    }
    throw new ConfigError(`could not read providers file ${file}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(
      `invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`${file} must contain a JSON object keyed by provider name`);
  }
  const out: Record<string, CustomProviderDef> = Object.create(null) as Record<string, CustomProviderDef>;
  for (const [name, raw] of Object.entries(parsed as Record<string, unknown>)) {
    out[name] = normalizeCustomProvider(name, raw);
  }
  return out;
}

/** Adds one custom provider to providers.json, preserving existing entries atomically. */
export function addCustomProvider(configDir: string, name: string, raw: unknown): CustomProviderDef {
  if (name === "add") {
    throw new ConfigError(`provider name "add" is reserved by the /provider add command; choose another name`);
  }
  const def = normalizeCustomProvider(name, raw);
  const file = customProvidersPath(configDir);
  const existing = loadCustomProviders(configDir);
  if (Object.hasOwn(existing, name)) {
    throw new ConfigError(`provider "${name}" already exists in ${file}`);
  }
  const out: Record<string, CustomProviderDef> = Object.create(null) as Record<string, CustomProviderDef>;
  for (const [key, value] of Object.entries(existing)) out[key] = value;
  out[name] = def;
  const json = JSON.stringify(out, null, 2) + "\n";
  const temp = path.join(
    configDir,
    `.providers-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, json, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      fs.chmodSync(temp, 0o600);
    } catch {
      // create mode already requested 0600; chmod is best-effort
    }
    fs.renameSync(temp, file);
  } catch (error) {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`could not write providers file ${file}: ${(error as Error).message}`);
  }
  return def;
}

export function listProviderChoices(opts: {
  env?: Record<string, string | undefined>;
  customProviders?: Record<string, CustomProviderDef>;
  baseUrl?: string;
} = {}): ProviderChoice[] {
  const env = opts.env ?? process.env;
  const customProviders = opts.customProviders ?? {};
  const baseUrlAvailable = Boolean((opts.baseUrl ?? env.KERN_BASE_URL)?.trim());
  const choices: ProviderChoice[] = [];
  for (const preset of Object.values(PRESETS)) {
    const needsBaseUrl = Boolean(preset.requiresBaseUrl) && !baseUrlAvailable;
    choices.push({
      name: preset.id,
      protocol: preset.protocol,
      defaultModel: preset.defaultModel,
      available: !needsBaseUrl && (Boolean(preset.keyless) || configuredKey(preset, env).length > 0),
      custom: false,
      ...(preset.apiKeyEnv ? { apiKeyEnv: preset.apiKeyEnv } : {}),
      keyless: Boolean(preset.keyless),
      ...(needsBaseUrl ? { needsBaseUrl: true } : {}),
    });
  }
  for (const name of Object.keys(customProviders).sort((a, b) => a.localeCompare(b))) {
    const def = customProviders[name]!;
    const available = def.apiKeyEnv ? (envValue(env, def.apiKeyEnv)?.trim().length ?? 0) > 0 : true;
    choices.push({
      name,
      protocol: def.protocol ?? "openai",
      defaultModel: def.defaultModel ?? "",
      available,
      custom: true,
      apiKeyEnv: def.apiKeyEnv ?? customKeyEnvName(name),
      keyless: !def.apiKeyEnv,
    });
  }
  return choices;
}

export function customProviderSecrets(
  customProviders: Record<string, CustomProviderDef>,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const secrets: string[] = [];
  for (const [name, def] of Object.entries(customProviders)) {
    const keyName = def.apiKeyEnv ?? customKeyEnvName(name);
    const value = envValue(env, keyName)?.trim();
    if (value && !secrets.includes(value)) secrets.push(value);
  }
  return secrets;
}

function configuredKey(preset: ProviderPreset, env: Record<string, string | undefined>): string {
  const names = preset.apiKeyEnv ? [preset.apiKeyEnv, ...(preset.apiKeyEnvFallbacks ?? [])] : [];
  for (const name of names) {
    const value = envValue(env, name);
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}

export function resolveProvider(opts: ResolveOptions): ResolvedProvider {
  const env = opts.env ?? process.env;
  const customProviders = opts.customProviders ?? {};
  let name = (opts.provider ?? env.KERN_PROVIDER ?? "").trim();
  if (!name) {
    if (env.KERN_BASE_URL) {
      name = "custom";
    } else {
      const detected = AUTO_ORDER.find((id) => {
        const preset = PRESETS[id];
        return preset ? configuredKey(preset, env).length > 0 : false;
      });
      if (detected) name = detected;
    }
  }
  if (!name) {
    throw new ConfigError(
      "no provider configured. Set a provider key (for example OPENAI_API_KEY or ANTHROPIC_API_KEY) or pass --provider.",
    );
  }

  const preset = Object.hasOwn(PRESETS, name) ? PRESETS[name] : undefined;
  const custom = !preset && Object.hasOwn(customProviders, name) ? customProviders[name] : undefined;
  if (!preset && !custom) {
    const names = [...Object.keys(PRESETS), ...Object.keys(customProviders)];
    throw new ConfigError(`unknown provider "${name}". Choose one of: ${names.join(", ")}`);
  }

  const protocol: Protocol = preset ? preset.protocol : (custom!.protocol ?? "openai");
  const defaultBaseUrl = preset ? preset.baseUrl : custom!.baseUrl;
  const defaultModel = preset ? preset.defaultModel : (custom!.defaultModel ?? "");
  const rawBaseUrl = (opts.baseUrl ?? env.KERN_BASE_URL ?? defaultBaseUrl).trim();
  if (!rawBaseUrl) throw new ConfigError(`provider "${name}" needs --base-url or KERN_BASE_URL`);
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(rawBaseUrl).replace(/\/+$/, "");
  } catch (error) {
    throw new ConfigError(
      `provider "${name}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let apiKey: string;
  if (preset) {
    apiKey = configuredKey(preset, env);
    if (!preset.keyless && !apiKey) {
      const keyName = preset.apiKeyEnv ?? "API key";
      const alternatives = preset.apiKeyEnvFallbacks ? ` (or ${preset.apiKeyEnvFallbacks.join(" / ")})` : "";
      throw new ConfigError(`missing ${keyName}${alternatives} for provider "${name}"`);
    }
  } else if (custom!.apiKeyEnv) {
    apiKey = envValue(env, custom!.apiKeyEnv)?.trim() ?? "";
    if (!apiKey) throw new ConfigError(`missing ${custom!.apiKeyEnv} for provider "${name}"`);
  } else {
    // Custom providers without apiKeyEnv may use <NAME>_API_KEY or be keyless local endpoints.
    apiKey = envValue(env, customKeyEnvName(name))?.trim() ?? "";
  }

  const savedOverride =
    opts.modelOverrides && Object.hasOwn(opts.modelOverrides, name)
      ? opts.modelOverrides[name]
      : undefined;
  const model = (opts.model ?? env.KERN_MODEL ?? savedOverride ?? defaultModel).trim();
  if (!model) {
    throw new ConfigError(`no model selected for provider "${name}"; pass --model or use /provider ${name} <model>`);
  }

  const sessionHeader = preset ? preset.sessionHeader : custom!.sessionHeader;
  const effortFormat: EffortFormat = preset ? preset.protocol : (custom!.effort ?? protocol);
  return {
    name,
    protocol,
    baseUrl,
    apiKey,
    model,
    effortFormat,
    ...(sessionHeader ? { sessionHeader } : {}),
  };
}

export function resolveProviderSwitch(opts: {
  name: string;
  model?: string;
  baseUrl?: string;
  env?: Record<string, string | undefined>;
  customProviders?: Record<string, CustomProviderDef>;
  modelOverrides?: Record<string, string>;
}): ResolvedProvider {
  return resolveProvider({
    provider: opts.name,
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.customProviders ? { customProviders: opts.customProviders } : {}),
    ...(opts.modelOverrides ? { modelOverrides: opts.modelOverrides } : {}),
  });
}

export function createProvider(resolved: ResolvedProvider): Provider {
  if (resolved.protocol === "anthropic") {
    return new AnthropicProvider({
      baseUrl: resolved.baseUrl,
      apiKey: resolved.apiKey,
      effortEnabled: resolved.effortFormat !== "none",
      ...(resolved.sessionHeader ? { sessionHeader: resolved.sessionHeader } : {}),
    });
  }
  return new OpenAIProvider({
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    effortEnabled: resolved.effortFormat !== "none",
    ...(resolved.sessionHeader ? { sessionHeader: resolved.sessionHeader } : {}),
  });
}

export function modelLabel(resolved: ResolvedProvider): string {
  return `${resolved.name}/${resolved.model}`;
}

export { ConfigError, ProviderError } from "./errors.ts";
