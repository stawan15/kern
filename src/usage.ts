import { sanitizeTerminalText, truncate } from "./util/format.ts";
import { VERSION } from "./version.ts";

export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";

export type UsageWindowKey = "rolling" | "weekly" | "monthly";

export interface UsageWindow {
  key: UsageWindowKey;
  label: "5h" | "7d" | "30d";
  /** Share of the window budget already used, 0-100 (API value). */
  usedPercent: number;
  /** Share of the window budget remaining, 0-100. */
  remainingPercent: number;
  status: string;
  resetsAt?: number;
}

export interface UsageSnapshot {
  fetchedAt: number;
  windows: UsageWindow[];
  limited: boolean;
}

const WINDOWS: ReadonlyArray<readonly [UsageWindowKey, "5h" | "7d" | "30d"]> = [
  ["rolling", "5h"],
  ["weekly", "7d"],
  ["monthly", "30d"],
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function parsePercent(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? clampPercent(value) : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? clampPercent(parsed) : undefined;
  }
  return undefined;
}

function parseResetAt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Parses the OpenCode Go usage response into the 5h / 7d / 30d windows. */
export function parseOpenCodeGoUsage(payload: unknown, fetchedAt = Date.now()): UsageSnapshot | undefined {
  if (!isRecord(payload) || !isRecord(payload.usage)) return undefined;
  const usage = payload.usage;
  const windows: UsageWindow[] = [];
  for (const [key, label] of WINDOWS) {
    const raw = usage[key];
    if (!isRecord(raw)) continue;
    const usedPercent = parsePercent(raw.percent);
    if (usedPercent === undefined) continue;
    const status = typeof raw.status === "string" ? raw.status : "unknown";
    const resetsAt = parseResetAt(raw.resetsAt);
    windows.push({
      key,
      label,
      usedPercent,
      remainingPercent: 100 - usedPercent,
      status,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  if (windows.length === 0) return undefined;
  return {
    fetchedAt,
    windows,
    limited: windows.some((window) => window.status === "rate-limited" || window.remainingPercent <= 0),
  };
}

/** Compact header line: "Go 5h 2% · 7d 38% · 30d 55%" (remaining quota). */
export function formatUsageCompact(snapshot: UsageSnapshot): string {
  const parts = snapshot.windows.map((window) => `${window.label} ${Math.round(window.remainingPercent)}%`);
  return `Go ${parts.join(" · ")}`;
}

export function formatUsageCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const total = Math.floor(ms / 1000);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${Math.max(0, total)}s`;
}

/** Multi-line breakdown used by `/usage`. */
export function formatUsageDetail(snapshot: UsageSnapshot, now = Date.now()): string[] {
  return snapshot.windows.map((window) => {
    const reset =
      window.resetsAt !== undefined ? ` · resets in ${formatUsageCountdown(window.resetsAt - now)}` : "";
    const limited = window.status === "rate-limited" ? " · rate limited" : "";
    return `${window.label}: ${Math.round(window.remainingPercent)}% left${reset}${limited}`;
  });
}

/** Derives the usage URL from an override base URL when possible. */
export function openCodeGoUsageUrl(baseUrl?: string): string {
  if (!baseUrl) return OPENCODE_GO_USAGE_URL;
  try {
    const origin = new URL(baseUrl).origin;
    return `${origin}/inference/go/v1/usage`;
  } catch {
    return OPENCODE_GO_USAGE_URL;
  }
}

export interface FetchUsageOptions {
  apiKey: string;
  baseUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function usageErrorMessage(status: number, payload: unknown, apiKey?: string): string {
  let detail = "";
  if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === "string") {
    let raw = sanitizeTerminalText(payload.error.message);
    if (apiKey) raw = raw.split(apiKey).join("[REDACTED]");
    detail = truncate(raw.replace(/\s+/g, " ").trim(), 200);
  }
  const suffix = detail ? `: ${detail}` : "";
  if (status === 401) return `OpenCode Go rejected the API key (401)${suffix}`;
  if (status === 403) return `OpenCode Go subscription required (403)${suffix}`;
  return `OpenCode Go usage request failed (${status})${suffix}`;
}

export async function fetchOpenCodeGoUsage(opts: FetchUsageOptions): Promise<UsageSnapshot> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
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
    if (opts.signal?.aborted) throw new Error("usage request aborted");
    const response = await fetchImpl(openCodeGoUsageUrl(opts.baseUrl), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        Accept: "application/json",
        "User-Agent": `kern/${VERSION}`,
      },
      signal: controller.signal,
    });
    const text = await response.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : undefined;
    } catch {
      if (response.ok) throw new Error("OpenCode Go usage response was not valid JSON");
    }
    if (!response.ok) throw new Error(usageErrorMessage(response.status, payload, opts.apiKey));
    const snapshot = parseOpenCodeGoUsage(payload);
    if (!snapshot) throw new Error("OpenCode Go usage response did not include usage windows");
    return snapshot;
  } catch (error) {
    if (opts.signal?.aborted) throw new Error("usage request aborted");
    if (timedOut) throw new Error(`usage request timed out after ${timeoutMs}ms`);
    if (error instanceof Error) throw error;
    throw new Error(String(error));
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
