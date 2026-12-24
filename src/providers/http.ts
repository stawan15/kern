export interface RetryConfig {
  /** Maximum time in milliseconds for one request including its streamed body. */
  timeoutMs: number;
  /** Number of extra attempts after the first transient failure. */
  maxRetries: number;
  /** Base delay for exponential backoff; Retry-After can override it. */
  retryDelayMs: number;
}

export class RequestTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`request timed out after ${timeoutMs}ms`);
    this.name = "RequestTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 10_000;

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
  return {
    timeoutMs: overrides.timeoutMs ?? envInt(env.KERN_TIMEOUT_MS, 300_000, 1000, 3_600_000),
    maxRetries: overrides.maxRetries ?? envInt(env.KERN_MAX_RETRIES, 2, 0, 10),
    retryDelayMs: overrides.retryDelayMs ?? envInt(env.KERN_RETRY_DELAY_MS, 500, 0, 60_000),
  };
}

function retryAfterMs(response: Response, fallback: number): number {
  const header = response.headers.get("retry-after");
  if (!header) return fallback;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  const date = Date.parse(header);
  if (!Number.isNaN(date)) {
    return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_AFTER_MS);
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

/**
 * Fetches a provider endpoint with a per-attempt timeout and bounded retries
 * for transient network failures and retryable HTTP statuses. Only complete
 * responses are returned, so streaming output is never duplicated.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  config: RetryConfig,
): Promise<Response> {
  const callerSignal = init.signal;
  let lastError: unknown;

  for (let attempt = 0; ; attempt++) {
    if (callerSignal?.aborted) throw new Error("request aborted");
    const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

    try {
      const response = await fetch(url, { ...init, signal });
      if (response.ok) return response;
      if (!RETRYABLE_STATUS.has(response.status) || attempt >= config.maxRetries) {
        return response;
      }
      const delay = retryAfterMs(response, config.retryDelayMs * 2 ** attempt);
      try {
        await response.body?.cancel();
      } catch {
        // ignore cancellation errors on a response being discarded
      }
      await sleep(delay, callerSignal);
    } catch (error) {
      if (callerSignal?.aborted) throw new Error("request aborted");
      const timedOut = timeoutSignal.aborted;
      const failure = timedOut ? new RequestTimeoutError(config.timeoutMs) : error;
      lastError = failure;
      if ((!timedOut && isAbortError(error)) || attempt >= config.maxRetries) throw failure;
      await sleep(config.retryDelayMs * 2 ** attempt, callerSignal);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("provider request failed");
}
