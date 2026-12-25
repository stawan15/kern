import crypto from "node:crypto";
import { normalizeBaseUrl, type Protocol } from "./providers/index.ts";
import { sanitizeTerminalText, truncate } from "./util/format.ts";
import { VERSION } from "./version.ts";

export interface ModelFetchRequest {
  name: string;
  protocol: Protocol;
  baseUrl: string;
  apiKeyEnv?: string;
}

export interface ModelListResult {
  models: string[];
  total: number;
  truncated: boolean;
}

export interface ListModelsOptions {
  protocol: Protocol;
  baseUrl: string;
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

export function providerModelsUrl(protocol: Protocol, baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl).replace(/\/+$/, "");
  if (protocol === "anthropic") {
    return base.endsWith("/v1") ? `${base}/models?limit=100` : `${base}/v1/models?limit=100`;
  }
  return `${base}/models`;
}

export function parseModelIds(payload: unknown): string[] {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.data)
      ? payload.data
      : isRecord(payload) && Array.isArray(payload.models)
        ? payload.models
        : [];
  const ids = new Set<string>();
  for (const item of list) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id) ids.add(id);
      continue;
    }
    if (!isRecord(item)) continue;
    const rawId = typeof item.id === "string" ? item.id : typeof item.name === "string" ? item.name : "";
    const id = rawId.trim();
    if (id) ids.add(id);
  }
  return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function modelListErrorMessage(status: number, payload: unknown): string {
  const detail =
    isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === "string"
      ? truncate(sanitizeTerminalText(payload.error.message).replace(/\s+/g, " ").trim(), 200)
      : "";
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
  const url = providerModelsUrl(opts.protocol, opts.baseUrl);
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
    if (!response.ok) throw new Error(modelListErrorMessage(response.status, payload));
    if (parseFailed) throw new Error("model list response was not valid JSON");
    const ids = parseModelIds(payload);
    if (ids.length === 0) throw new Error("provider returned no models");
    const truncated = ids.length > maxModels;
    return {
      models: ids.slice(0, maxModels),
      total: ids.length,
      truncated,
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

/**
 * Small in-memory cache for fetched provider model lists. Explicit fetches
 * only; TTL avoids hammering provider endpoints while switching in the menu.
 */
export class ModelCatalog {
  private readonly cache = new Map<string, { result: ModelListResult; expiresAt: number }>();
  private readonly inFlight = new Map<string, Promise<ModelListResult>>();

  constructor(private readonly opts: ModelCatalogOptions = {}) {}

  async list(request: {
    protocol: Protocol;
    baseUrl: string;
    apiKey?: string;
    signal?: AbortSignal;
  }): Promise<ModelListResult> {
    const baseUrl = normalizeBaseUrl(request.baseUrl).replace(/\/+$/, "");
    const key = crypto
      .createHash("sha256")
      .update(`${request.protocol}\n${baseUrl}\n${request.apiKey ?? ""}`)
      .digest("hex");
    const now = this.opts.now?.() ?? Date.now();
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > now) return hit.result;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const task = listProviderModels({
      protocol: request.protocol,
      baseUrl,
      ...(request.apiKey ? { apiKey: request.apiKey } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
      ...(this.opts.timeoutMs !== undefined ? { timeoutMs: this.opts.timeoutMs } : {}),
    })
      .then((result) => {
        const ttlMs = this.opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
        this.cache.set(key, { result, expiresAt: now + ttlMs });
        if (this.cache.size > MAX_CACHE_ENTRIES) {
          const oldest = this.cache.keys().next().value;
          if (oldest !== undefined) this.cache.delete(oldest);
        }
        return result;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, task);
    return task;
  }
}
