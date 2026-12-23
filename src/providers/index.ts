import type { Provider } from "../types.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { ConfigError } from "./errors.ts";
import { OpenAIProvider } from "./openai.ts";

export type Protocol = "openai" | "anthropic";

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
];

export interface ResolveOptions {
  provider?: string;
  model?: string;
  baseUrl?: string;
  env?: Record<string, string | undefined>;
}

export interface ResolvedProvider {
  name: string;
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  sessionHeader?: string;
}

function configuredKey(preset: ProviderPreset, env: Record<string, string | undefined>): string {
  const names = preset.apiKeyEnv ? [preset.apiKeyEnv, ...(preset.apiKeyEnvFallbacks ?? [])] : [];
  for (const name of names) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}

export function resolveProvider(opts: ResolveOptions): ResolvedProvider {
  const env = opts.env ?? process.env;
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

  const preset = PRESETS[name];
  if (!preset) {
    throw new ConfigError(`unknown provider "${name}". Choose one of: ${Object.keys(PRESETS).join(", ")}`);
  }

  const baseUrl = (opts.baseUrl ?? env.KERN_BASE_URL ?? preset.baseUrl).trim().replace(/\/+$/, "");
  if (!baseUrl) throw new ConfigError(`provider "${name}" needs --base-url or KERN_BASE_URL`);

  const apiKey = configuredKey(preset, env);
  if (!preset.keyless && !apiKey) {
    const keyName = preset.apiKeyEnv ?? "API key";
    const alternatives = preset.apiKeyEnvFallbacks ? ` (or ${preset.apiKeyEnvFallbacks.join(" / ")})` : "";
    throw new ConfigError(`missing ${keyName}${alternatives} for provider "${name}"`);
  }

  const model = (opts.model ?? env.KERN_MODEL ?? preset.defaultModel).trim();
  if (!model) throw new ConfigError(`no model selected for provider "${name}"; pass --model`);

  return {
    name,
    protocol: preset.protocol,
    baseUrl,
    apiKey,
    model,
    ...(preset.sessionHeader ? { sessionHeader: preset.sessionHeader } : {}),
  };
}

export function createProvider(resolved: ResolvedProvider): Provider {
  if (resolved.protocol === "anthropic") {
    return new AnthropicProvider({ baseUrl: resolved.baseUrl, apiKey: resolved.apiKey });
  }
  return new OpenAIProvider({
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    ...(resolved.sessionHeader ? { sessionHeader: resolved.sessionHeader } : {}),
  });
}

export function modelLabel(resolved: ResolvedProvider): string {
  return `${resolved.name}/${resolved.model}`;
}

export { ConfigError, ProviderError } from "./errors.ts";
