import { expect, test } from "bun:test";
import {
  fallbackEnv,
  formatFallback,
  parseFallbackSpec,
  resolveFallback,
} from "../src/fallback.ts";

test("parseFallbackSpec handles provider/model syntax and disabling", () => {
  expect(parseFallbackSpec("")).toBeUndefined();
  expect(parseFallbackSpec("off")).toBeUndefined();
  expect(parseFallbackSpec("NONE")).toBeUndefined();
  expect(parseFallbackSpec(" openrouter ")).toEqual({ provider: "openrouter" });
  expect(parseFallbackSpec("openrouter/openai/gpt-5.4-mini")).toEqual({
    provider: "openrouter",
    model: "openai/gpt-5.4-mini",
  });
  expect(() => parseFallbackSpec("/model")).toThrow("fallback must be");
  expect(() => parseFallbackSpec("openai/")).toThrow("must not be empty");
  expect(() => parseFallbackSpec("open ai/model")).toThrow("must not contain spaces");
  expect(() => parseFallbackSpec("openai/bad\x01model")).toThrow("control characters");
});

test("fallbackEnv strips primary-only overrides but keeps provider keys", () => {
  const env = {
    KERN_MODEL: "primary-model",
    KERN_BASE_URL: "https://primary.test/v1",
    KERN_PROVIDER: "openai",
    OPENROUTER_API_KEY: "or-key",
  };
  expect(fallbackEnv(env)).toEqual({ OPENROUTER_API_KEY: "or-key" });
});

test("resolveFallback resolves provider defaults, explicit models, overrides and custom providers", () => {
  const fallback = resolveFallback("openrouter/openai/gpt-5.4-mini", {
    env: {
      OPENROUTER_API_KEY: "or-key",
      KERN_MODEL: "wrong-model",
      KERN_BASE_URL: "https://wrong.example/v1",
    },
  });
  expect(fallback?.name).toBe("openrouter");
  expect(fallback?.model).toBe("openai/gpt-5.4-mini");
  expect(fallback?.resolved.apiKey).toBe("or-key");
  expect(fallback?.resolved.baseUrl).toBe("https://openrouter.ai/api/v1");
  expect(fallback?.provider).toBeDefined();
  expect(formatFallback(fallback!)).toBe("openrouter/openai/gpt-5.4-mini");

  const defaults = resolveFallback("deepseek", {
    env: { DEEPSEEK_API_KEY: "ds-key" },
  });
  expect(defaults?.model).toBe("deepseek-chat");

  const custom = resolveFallback("local", {
    env: { LOCAL_KEY: "local-key" },
    customProviders: {
      local: {
        baseUrl: "http://127.0.0.1:1234/v1",
        defaultModel: "local-default",
        apiKeyEnv: "LOCAL_KEY",
      },
    },
    modelOverrides: { local: "saved-model" },
  });
  expect(custom?.model).toBe("saved-model");
  expect(custom?.resolved.baseUrl).toBe("http://127.0.0.1:1234/v1");
  expect(resolveFallback("off", { env: {} })).toBeUndefined();
  expect(() => resolveFallback("anthropic", { env: {} })).toThrow("missing ANTHROPIC_API_KEY");
});
