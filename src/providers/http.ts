import type { RetryInfo } from "../types.ts";

export interface RetryConfig {
  /** Maximum time to wait for response headers. */
  headerTimeoutMs: number;
  /** Maximum gap between streamed response chunks. */
  chunkTimeoutMs: number;
  /** Number of extra attempts after the first transient failure. */
  maxRetries: number;
  /** Base delay for exponential backoff; Retry-After can override it. */
  retryDelayMs: number;
}

export type TimeoutKind = "header" | "chunk";

export class RequestTimeoutError extends Error {
  readonly kind: TimeoutKind;
  readonly timeoutMs: number;

  constructor(kind: TimeoutKind, timeoutMs: number) {
    super(
      kind === "header"
        ? `request timed out waiting for response headers after ${timeoutMs}ms`
        : `stream timed out after ${timeoutMs}ms without data`,
    );
    this.name = "RequestTimeoutError";
    this.kind = kind;
    this.timeoutMs = timeoutMs;
  }
}

export interface FetchWithRetryResult {
  response: Response;
  /** Clears the caller abort listener; safe to call more than once. */
  dispose: () => void;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
export const MAX_RETRY_DELAY_MS = 10_000;
export const DEFAULT_HEADER_TIMEOUT_MS = 300_000;
export const DEFAULT_CHUNK_TIMEOUT_MS = 300_000;

function envInt(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

export function retryConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<RetryConfig> = {},
): RetryConfig {
  const legacyTimeout = envInt(env.KERN_TIMEOUT_MS, DEFAULT_HEADER_TIMEOUT_MS, 1, 3_600_000);
  return {
    headerTimeoutMs:
      overrides.headerTimeoutMs ??
      envInt(env.KERN_HEADER_TIMEOUT_MS, legacyTimeout, 1, 3_600_000),
    chunkTimeoutMs:
      overrides.chunkTimeoutMs ??
      envInt(env.KERN_CHUNK_TIMEOUT_MS, legacyTimeout, 1, 3_600_000),
    maxRetries: overrides.maxRetries ?? envInt(env.KERN_MAX_RETRIES, 2, 0, 10),
    retryDelayMs: overrides.retryDelayMs ?? envInt(env.KERN_RETRY_DELAY_MS, 500, 0, 60_000),
  };
}

/** Exponential backoff delay capped at MAX_RETRY_DELAY_MS. */
export function backoffDelayMs(config: RetryConfig, attempt: number): number {
  return Math.min(config.retryDelayMs * 2 ** Math.max(0, attempt), MAX_RETRY_DELAY_MS);
}

export function retryAfterMs(response: Response, fallback: number): number {
  const header = response.headers.get("retry-after")?.trim();
  if (!header) return fallback;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
  }
  const date = Date.parse(header);
  if (!Number.isNaN(date)) {
    return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_DELAY_MS);
  }
  return fallback;
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new Error("request aborted"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.message === "request aborted")
  );
}

function notifyRetry(onRetry: ((info: RetryInfo) => void) | undefined, info: RetryInfo): void {
  if (!onRetry) return;
  try {
    onRetry(info);
  } catch {
    // observer errors must not break provider retries
  }
}

interface AttemptContext {
  controller: AbortController;
  headerTimedOut: () => boolean;
  clearHeaderTimer: () => void;
  dispose: () => void;
}

function createAttempt(headerTimeoutMs: number, callerSignal?: AbortSignal | null): AttemptContext {
  const controller = new AbortController();
  let headerTimedOut = false;
  let timerCleared = false;
  let disposed = false;
  const timer = setTimeout(() => {
    headerTimedOut = true;
    controller.abort();
  }, headerTimeoutMs);
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const clearHeaderTimer = () => {
    if (timerCleared) return;
    timerCleared = true;
    clearTimeout(timer);
  };
  return {
    controller,
    headerTimedOut: () => headerTimedOut,
    clearHeaderTimer,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearHeaderTimer();
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

/** Replaces the response body with a stream that times out between chunks. */
function withChunkTimeout(response: Response, chunkTimeoutMs: number, controller: AbortController): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const wrapped = new ReadableStream<Uint8Array>({
    async pull(stream) {
      let timedOut = false;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new RequestTimeoutError("chunk", chunkTimeoutMs));
        }, chunkTimeoutMs);
      });
      try {
        const result = await Promise.race([reader.read(), timeout]);
        clearTimer();
        if (result.done) {
          closed = true;
          stream.close();
          return;
        }
        stream.enqueue(result.value);
      } catch (error) {
        clearTimer();
        if (!closed) {
          closed = true;
          try {
            await reader.cancel();
          } catch {
            // source already aborted
          }
        }
        stream.error(timedOut ? new RequestTimeoutError("chunk", chunkTimeoutMs) : error);
      }
    },
    cancel(reason) {
      clearTimer();
      closed = true;
      return reader.cancel(reason);
    },
  });
  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Fetches a provider endpoint with a header timeout and bounded retries for
 * transient network/timeout/status failures. Once headers arrive the timeout
 * switches to a per-chunk idle timeout enforced on the returned body. Callers
 * must call `dispose()` after consuming or cancelling the response body.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  config: RetryConfig,
  onRetry?: (info: RetryInfo) => void,
): Promise<FetchWithRetryResult> {
  const callerSignal = init.signal;
  let lastError: unknown;

  for (let attempt = 0; ; attempt++) {
    if (callerSignal?.aborted) throw new Error("request aborted");
    const ctx = createAttempt(config.headerTimeoutMs, callerSignal);
    try {
      const response = await fetch(url, { ...init, signal: ctx.controller.signal });
      ctx.clearHeaderTimer();
      const retryable = !response.ok && RETRYABLE_STATUS.has(response.status) && attempt < config.maxRetries;
      if (!retryable) {
        const finalResponse = response.body
          ? withChunkTimeout(response, config.chunkTimeoutMs, ctx.controller)
          : response;
        return { response: finalResponse, dispose: ctx.dispose };
      }
      const delay = retryAfterMs(response, backoffDelayMs(config, attempt));
      try {
        await response.body?.cancel();
      } catch {
        // ignored response already gone
      }
      ctx.dispose();
      notifyRetry(onRetry, {
        attempt: attempt + 1,
        maxRetries: config.maxRetries,
        delayMs: delay,
        reason: `HTTP ${response.status}`,
        status: response.status,
      });
      await sleep(delay, callerSignal);
    } catch (error) {
      ctx.dispose();
      if (callerSignal?.aborted || (isAbortError(error) && !ctx.headerTimedOut())) {
        throw new Error("request aborted");
      }
      const timedOut = ctx.headerTimedOut();
      const failure = timedOut ? new RequestTimeoutError("header", config.headerTimeoutMs) : error;
      lastError = failure;
      if ((!timedOut && isAbortError(error)) || attempt >= config.maxRetries) throw failure;
      const delay = backoffDelayMs(config, attempt);
      notifyRetry(onRetry, {
        attempt: attempt + 1,
        maxRetries: config.maxRetries,
        delayMs: delay,
        reason: failure instanceof Error ? failure.message : "network error",
      });
      await sleep(delay, callerSignal);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("provider request failed");
}
