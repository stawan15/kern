import crypto from "node:crypto";
import {
  customKeyEnvName,
  isBuiltInProviderName,
  normalizeBaseUrl,
  type Protocol,
  type ResolvedProvider,
} from "./providers/index.ts";
import { ConfigError } from "./providers/errors.ts";
import { sanitizeTerminalText, truncate } from "./util/format.ts";
import { VERSION } from "./version.ts";

export interface ModelFetchRequest {
  name: string;
  protocol: Protocol;
  baseUrl: string;
  apiKeyEnv?: string;
  /** Explicit key entered for a preset quick setup (session-only, never persisted). */
  apiKey?: string;
}

export interface ModelMetadata {
  name?: string;
  contextLimit?: number;
  outputLimit?: number;
  /** USD per 1M input tokens. */
  inputPrice?: number;
  /** USD per 1M output tokens. */
  outputPrice?: number;
}

export interface ModelListResult {
  models: string[];
  total: number;
  truncated: boolean;
  metadata?: Record<string, ModelMetadata>;
}

export interface ListModelsOptions {
  protocol: Protocol;
  baseUrl: string;
  /** Provider preset name (needed for provider-specific model list URLs). */
  provider?: string;
  apiKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  maxModels?: number;
  fetchImpl?: typeof fetch;
}

export interface ModelCatalogOptions {
  fetchImpl?: typeof fetch;
  ttlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_BYTES = 1_000_000;
const DEFAULT_MAX_MODELS = 200;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function providerModelsUrl(protocol: Protocol, baseUrl: string, provider?: string): string {
  const base = normalizeBaseUrl(baseUrl).replace(/\/+$/, "");
  if (provider === "opencode-go") {
    // OpenCode Go serves chats under /openai/v1 but lists models under /v1.
    if (base.endsWith("/openai/v1")) {
      return `${base.slice(0, -"/openai/v1".length)}/v1/models`;
    }
    return `${base}/models`;
  }
  if (protocol === "anthropic") {
    return base.endsWith("/v1") ? `${base}/models?limit=100` : `${base}/v1/models?limit=100`;
  }
  return `${base}/models`;
}

function cleanModelId(rawId: string): string {
  return Array.from(
    sanitizeTerminalText(rawId)
      .replace(/[\r\n\t]+/g, " ")
      .trim(),
  )
    .slice(0, 256)
    .join("");
}

const NON_CHAT_MODEL_TYPES = new Set([
  "embedding",
  "embeddings",
  "decision",
  "image",
  "audio",
  "moderation",
  "rerank",
  "speech",
  "transcription",
  "video",
]);

function modelMetadataFrom(item: Record<string, unknown>): ModelMetadata | undefined {
  const meta: ModelMetadata = {};
  if (typeof item.name === "string" && item.name.trim()) {
    meta.name = truncate(sanitizeTerminalText(item.name).replace(/\s+/g, " ").trim(), 120);
  }
  if (isRecord(item.limit)) {
    if (typeof item.limit.context === "number" && Number.isFinite(item.limit.context) && item.limit.context > 0) {
      meta.contextLimit = Math.floor(item.limit.context);
    }
    if (typeof item.limit.output === "number" && Number.isFinite(item.limit.output) && item.limit.output > 0) {
      meta.outputLimit = Math.floor(item.limit.output);
    }
  }
  if (isRecord(item.cost) && isRecord(item.cost.text)) {
    const input = isRecord(item.cost.text.input) ? item.cost.text.input : undefined;
    const output = item.cost.text.output;
    if (typeof input?.price === "number" && Number.isFinite(input.price) && input.price >= 0) {
      meta.inputPrice = input.price;
    }
    if (isRecord(output) && typeof output.price === "number" && Number.isFinite(output.price) && output.price >= 0) {
      meta.outputPrice = output.price;
    }
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function parseModelEntries(payload: unknown): { ids: string[]; metadata: Record<string, ModelMetadata> } {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.data)
      ? payload.data
      : isRecord(payload) && Array.isArray(payload.models)
        ? payload.models
        : [];
  const entries = new Map<string, ModelMetadata | undefined>();
  for (const item of list) {
    if (typeof item === "string") {
      const id = cleanModelId(item);
      if (id && !entries.has(id)) entries.set(id, undefined);
      continue;
    }
    if (!isRecord(item)) continue;
    if (typeof item.type === "string" && NON_CHAT_MODEL_TYPES.has(item.type.toLowerCase())) {
      continue;
    }
    const rawId = typeof item.id === "string" ? item.id : typeof item.name === "string" ? item.name : "";
    const id = cleanModelId(rawId);
    if (!id || entries.has(id)) continue;
    entries.set(id, modelMetadataFrom(item));
  }
  const sorted = [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const metadata: Record<string, ModelMetadata> = Object.create(null) as Record<string, ModelMetadata>;
  for (const id of sorted) {
    const meta = entries.get(id);
    if (meta) metadata[id] = meta;
  }
  return { ids: sorted, metadata };
}

export function parseModelIds(payload: unknown): string[] {
  return parseModelEntries(payload).ids;
}

function modelListErrorMessage(status: number, payload: unknown, apiKey?: string): string {
  let detail = "";
  if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === "string") {
    let raw = sanitizeTerminalText(payload.error.message);
    if (apiKey) raw = raw.split(apiKey).join("[REDACTED]");
    detail = truncate(raw.replace(/\s+/g, " ").trim(), 200);
  }
  const suffix = detail ? `: ${detail}` : "";
  if (status === 401) return `model list rejected the API key (401)${suffix}`;
  if (status === 403) return `model list forbidden (403)${suffix}`;
  if (status === 404) return `model list endpoint not found (404)${suffix}`;
  return `model list request failed (${status})${suffix}`;
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // stream already gone
        }
        throw new Error(`model list response was too large (limit ${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
  const decoder = new TextDecoder();
  let text = "";
  for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

/** Explicitly fetches the model id list from an OpenAI-compatible or Anthropic endpoint. */
export async function listProviderModels(opts: ListModelsOptions): Promise<ModelListResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxModels = opts.maxModels ?? DEFAULT_MAX_MODELS;
  const url = providerModelsUrl(opts.protocol, opts.baseUrl, opts.provider);
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": `kern/${VERSION}`,
  };
  if (opts.protocol === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (opts.apiKey) headers["x-api-key"] = opts.apiKey;
  } else if (opts.apiKey) {
    headers.Authorization = `Bearer ${opts.apiKey}`;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    if (opts.signal?.aborted) throw new Error("model list request aborted");
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const text = await readLimitedText(response, maxBytes);
    let payload: unknown;
    let parseFailed = false;
    try {
      payload = text ? JSON.parse(text) : undefined;
    } catch {
      parseFailed = true;
    }
    if (!response.ok) throw new Error(modelListErrorMessage(response.status, payload, opts.apiKey));
    if (parseFailed) throw new Error("model list response was not valid JSON");
    const parsed = parseModelEntries(payload);
    if (parsed.ids.length === 0) throw new Error("provider returned no models");
    const truncated = parsed.ids.length > maxModels;
    const models = parsed.ids.slice(0, maxModels);
    const metadata: Record<string, ModelMetadata> = Object.create(null) as Record<string, ModelMetadata>;
    for (const id of models) {
      const meta = parsed.metadata[id];
      if (meta && Object.hasOwn(parsed.metadata, id)) metadata[id] = meta;
    }
    return {
      models,
      total: parsed.ids.length,
      truncated,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };
  } catch (error) {
    if (opts.signal?.aborted) throw new Error("model list request aborted");
    if (timedOut) throw new Error(`model list request timed out after ${timeoutMs}ms`);
    if (error instanceof Error) throw error;
    throw new Error(String(error));
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

interface InFlightModelFetch {
  controller: AbortController;
  waiters: number;
  promise: Promise<ModelListResult>;
}

/**
 * Small in-memory cache for fetched provider model lists. Explicit fetches
 * only; TTL avoids hammering provider endpoints while switching in the menu.
 * Concurrent fetches share one request, but each waiter owns its abort signal;
 * the shared request is aborted only when every waiter has gone away.
 */
export class ModelCatalog {
  private readonly cache = new Map<string, { result: ModelListResult; expiresAt: number }>();
  private readonly inFlight = new Map<string, InFlightModelFetch>();
  private readonly contextLimits = new Map<string, Map<string, number>>();

  constructor(private readonly opts: ModelCatalogOptions = {}) {}

  private contextKey(provider: string | undefined, baseUrl: string): string {
    return `${provider ?? ""}\n${baseUrl}`;
  }

  /** Returns a previously fetched model context window, if known. */
  contextLimit(provider: string | undefined, baseUrl: string, model: string): number | undefined {
    let normalized = baseUrl.trim();
    try {
      normalized = normalizeBaseUrl(baseUrl).replace(/\/+$/, "");
    } catch {
      // fall back to raw key
    }
    return this.contextLimits.get(this.contextKey(provider, normalized))?.get(model);
  }

  async list(request: {
    provider?: string;
    protocol: Protocol;
    baseUrl: string;
    apiKey?: string;
    signal?: AbortSignal;
    refresh?: boolean;
  }): Promise<ModelListResult> {
    if (request.signal?.aborted) throw new Error("model list request aborted");
    const baseUrl = normalizeBaseUrl(request.baseUrl).replace(/\/+$/, "");
    const key = crypto
      .createHash("sha256")
      .update(`${request.provider ?? ""}\n${request.protocol}\n${baseUrl}\n${request.apiKey ?? ""}`)
      .digest("hex");
    const now = this.opts.now?.() ?? Date.now();
    const hit = this.cache.get(key);
    if (!request.refresh && hit && hit.expiresAt > now) return hit.result;
    let entry = this.inFlight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const created: InFlightModelFetch = {
        controller,
        waiters: 0,
        promise: Promise.resolve({ models: [], total: 0, truncated: false }),
      };
      created.promise = listProviderModels({
        ...(request.provider ? { provider: request.provider } : {}),
        protocol: request.protocol,
        baseUrl,
        ...(request.apiKey ? { apiKey: request.apiKey } : {}),
        signal: controller.signal,
        ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        ...(this.opts.timeoutMs !== undefined ? { timeoutMs: this.opts.timeoutMs } : {}),
      })
        .then((result) => {
          if (!controller.signal.aborted) {
            const ttlMs = this.opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
            this.cache.set(key, { result, expiresAt: now + ttlMs });
            if (this.cache.size > MAX_CACHE_ENTRIES) {
              const oldest = this.cache.keys().next().value;
              if (oldest !== undefined) this.cache.delete(oldest);
            }
            const groupKey = this.contextKey(request.provider, baseUrl);
            const limits = new Map<string, number>();
            for (const [model, meta] of Object.entries(result.metadata ?? {})) {
              if (meta.contextLimit) limits.set(model, meta.contextLimit);
            }
            this.contextLimits.delete(groupKey);
            this.contextLimits.set(groupKey, limits);
            if (this.contextLimits.size > MAX_CACHE_ENTRIES) {
              const oldest = this.contextLimits.keys().next().value;
              if (oldest !== undefined) this.contextLimits.delete(oldest);
            }
          }
          return result;
        })
        .finally(() => {
          if (this.inFlight.get(key) === created) this.inFlight.delete(key);
        });
      this.inFlight.set(key, created);
      entry = created;
    }
    return this.attachWaiter(key, entry, request.signal);
  }

  private attachWaiter(
    key: string,
    entry: InFlightModelFetch,
    signal?: AbortSignal,
  ): Promise<ModelListResult> {
    if (signal?.aborted) return Promise.reject(new Error("model list request aborted"));
    entry.waiters++;
    return new Promise<ModelListResult>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        entry.waiters--;
        if (entry.waiters <= 0) {
          if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
          entry.controller.abort();
        }
        reject(new Error("model list request aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(
        (result) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          entry.waiters--;
          resolve(result);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          entry.waiters--;
          reject(error);
        },
      );
    });
  }
}

export function createProviderModelFetcher(
  catalog: ModelCatalog,
  resolveProvider: (
    providerName: string,
  ) => Pick<ResolvedProvider, "name" | "protocol" | "baseUrl" | "apiKey">,
): (
  providerName: string,
  signal?: AbortSignal,
  options?: { refresh?: boolean },
) => Promise<ModelListResult> {
  return (providerName, signal, options) => {
    const resolved = resolveProvider(providerName);
    return catalog.list({
      provider: resolved.name,
      protocol: resolved.protocol,
      baseUrl: resolved.baseUrl,
      ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
      ...(signal ? { signal } : {}),
      ...(options?.refresh ? { refresh: true } : {}),
    });
  };
}

export function createModelFetcher(
  catalog: ModelCatalog,
  envSource: Record<string, string | undefined> | (() => Record<string, string | undefined>) = process.env,
): (request: ModelFetchRequest, signal?: AbortSignal) => Promise<ModelListResult> {
  return async (request, signal) => {
    const explicitKey = request.apiKey?.trim();
    if (explicitKey) {
      return catalog.list({
        provider: request.name,
        protocol: request.protocol,
        baseUrl: request.baseUrl,
        apiKey: explicitKey,
        ...(signal ? { signal } : {}),
      });
    }
    if (isBuiltInProviderName(request.name)) {
      throw new ConfigError(`cannot fetch models for built-in provider name "${request.name}"`);
    }
    const explicitEnv = request.apiKeyEnv?.trim();
    const keyEnv = explicitEnv || customKeyEnvName(request.name);
    const env = typeof envSource === "function" ? envSource() : envSource;
    const raw = Object.hasOwn(env, keyEnv) ? env[keyEnv] : undefined;
    const envValue = typeof raw === "string" ? raw.trim() : "";
    if (explicitEnv && !envValue) {
      throw new ConfigError(`missing ${keyEnv} in environment`);
    }
    return catalog.list({
      provider: request.name,
      protocol: request.protocol,
      baseUrl: request.baseUrl,
      ...(envValue ? { apiKey: envValue } : {}),
      ...(signal ? { signal } : {}),
    });
  };
}
