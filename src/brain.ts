import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { ConfigError } from "./providers/index.ts";
import { graphemes } from "./terminal/ansi.ts";
import { sanitizeTerminalText } from "./util/format.ts";

/** Opt-in client settings for the local Second Brain HTTP API (read-only recall). */
export interface BrainConfig {
  url: string;
  /** PIN override from KERN_BRAIN_PIN (never written to disk or logs). */
  pin?: string;
  pinFile: string;
  allowRemote: boolean;
}

export interface BrainSearchHit {
  kind: string;
  wiki?: boolean;
  sessionId?: string | null;
  sessionTitle?: string | null;
  directory?: string;
  snippet?: string;
  path?: string;
  topic?: string;
  toolName?: string | null;
  timeUpdated?: number;
  [key: string]: unknown;
}

export interface BrainSearchResult {
  query: string;
  results: BrainSearchHit[];
}

export interface BrainSessionSummary {
  id: string;
  title?: string | null;
  directory?: string | null;
  agent?: string | null;
  model_id?: string | null;
  time_updated?: number;
  tool_calls?: number;
  outcome?: string | null;
}

export interface BrainRecentResult {
  total: number;
  sessions: BrainSessionSummary[];
}

export interface BrainClient {
  readonly config: BrainConfig;
  health(signal?: AbortSignal): Promise<{ ok: boolean; version?: string }>;
  search(query: string, limit?: number, signal?: AbortSignal): Promise<BrainSearchResult>;
  recent(limit?: number, signal?: AbortSignal): Promise<BrainRecentResult>;
}

export class BrainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrainError";
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const TIMEOUT_MS = 1500;
const MAX_BYTES = 512 * 1024;
const MAX_ERROR_BYTES = 4 * 1024;
const MAX_QUERY_LENGTH = 512;
const MAX_FORMATTED_CHARS = 4_000;

function enabledFlag(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "on", "yes"].includes(value.trim().toLowerCase());
}

/** Resolve opt-in Second Brain configuration from CLI flags + env (undefined = disabled). */
export function resolveBrainConfig(
  options: { brain?: boolean },
  env: Record<string, string | undefined> = process.env,
): BrainConfig | undefined {
  const enabled = options.brain !== undefined ? options.brain : enabledFlag(env.KERN_BRAIN);
  if (!enabled) return undefined;
  const rawUrl = (env.KERN_BRAIN_URL || "http://127.0.0.1:4777").trim();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ConfigError(`KERN_BRAIN_URL must be a valid URL (got "${rawUrl}")`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError("KERN_BRAIN_URL must start with http:// or https://");
  }
  if (parsed.username || parsed.password) {
    throw new ConfigError("KERN_BRAIN_URL must not include credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new ConfigError("KERN_BRAIN_URL must not include a query string or fragment");
  }
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  const allowRemote = enabledFlag(env.KERN_BRAIN_ALLOW_REMOTE);
  if (!loopback && !allowRemote) {
    throw new ConfigError(
      `KERN_BRAIN_URL must be loopback (localhost/127.0.0.1) unless KERN_BRAIN_ALLOW_REMOTE=1 is set`,
    );
  }
  if (!loopback && parsed.protocol !== "https:") {
    throw new ConfigError("non-loopback KERN_BRAIN_URL must use https://");
  }
  const pin = (env.KERN_BRAIN_PIN || "").trim();
  const pinFile =
    env.KERN_BRAIN_PIN_FILE || path.join(homedir(), ".config", "second-brain", "auth.pin");
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const url = `${parsed.origin}${basePath}`;
  return { url, ...(pin ? { pin } : {}), pinFile, allowRemote };
}

function cleanText(value: unknown): string {
  return sanitizeTerminalText(String(value ?? ""))
    .replace(/<mark>(.*?)<\/mark>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(text: string, max: number): string {
  const chars = graphemes(text);
  return chars.length <= max ? text : chars.slice(0, Math.max(1, max - 1)).join("") + "…";
}

function fmtWhen(ms: unknown): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "unknown date";
  const date = new Date(n);
  if (Number.isNaN(date.getTime())) return "unknown date";
  try {
    return date.toISOString().replace("T", " ").slice(0, 16) + "Z";
  } catch {
    return "unknown date";
  }
}

function capLines(lines: string[], maxChars = MAX_FORMATTED_CHARS): string[] {
  const out: string[] = [];
  let total = 0;
  for (const line of lines) {
    if (total + line.length + 1 > maxChars) {
      out.push("- … output truncated");
      break;
    }
    out.push(line);
    total += line.length + 1;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function brainSessionLink(baseUrl: string, id: string): string {
  return `${baseUrl}/#/s/${encodeURIComponent(id)}`;
}

export function formatBrainSearchLines(baseUrl: string, result: BrainSearchResult): string[] {
  const hits = result.results.filter(isRecord);
  const lines: string[] = [
    `Second Brain search: "${clip(cleanText(result.query), 80)}" (${hits.length} result${hits.length === 1 ? "" : "s"})`,
  ];
  for (const r of hits.slice(0, 8)) {
    const snippet = clip(cleanText(r.snippet), 200);
    if (r.kind === "wiki" || r.wiki) {
      const path = clip(cleanText(r.path), 240);
      lines.push(
        `- [wiki] ${clip(cleanText(r.topic), 40)} · ${clip(cleanText(r.sessionTitle), 90)} — ${snippet}`,
      );
      lines.push(`  open: ${baseUrl}/#/wiki?path=${encodeURIComponent(path)}`);
    } else {
      const tool = r.toolName ? ` [${clip(cleanText(r.toolName), 32)}]` : "";
      lines.push(
        `- [${clip(cleanText(r.kind), 24) || "session"}]${tool} ${clip(cleanText(r.sessionTitle) || "(untitled)", 90)} — ${clip(cleanText(r.directory), 160)} — ${fmtWhen(r.timeUpdated)}`,
      );
      if (snippet) lines.push(`  ${snippet}`);
      if (r.sessionId) {
        lines.push(`  open: ${brainSessionLink(baseUrl, clip(cleanText(r.sessionId), 120))}`);
      }
    }
  }
  return capLines(lines);
}

export function formatBrainRecentLines(baseUrl: string, result: BrainRecentResult): string[] {
  const sessions = result.sessions.filter(isRecord);
  const total = Number.isFinite(Number(result.total)) ? Number(result.total) : sessions.length;
  const lines: string[] = [`Second Brain recent sessions (${sessions.length} of ${total})`];
  for (const s of sessions.slice(0, 10)) {
    const toolCalls = Number.isFinite(Number(s.tool_calls)) ? Number(s.tool_calls) : 0;
    lines.push(
      `- [${fmtWhen(s.time_updated)}] ${clip(cleanText(s.title) || "(untitled)", 90)} — ${clip(cleanText(s.directory), 160)} — ${clip(cleanText(s.agent), 60) || "agent"}${s.model_id ? `/${clip(cleanText(s.model_id), 80)}` : ""} — ${toolCalls} tools — id: ${clip(cleanText(s.id), 120)}`,
    );
    lines.push(`  open: ${brainSessionLink(baseUrl, clip(cleanText(s.id), 120))}`);
  }
  return capLines(lines);
}

export async function loadBrainPin(config: BrainConfig): Promise<string> {
  if (config.pin) return config.pin;
  try {
    return (await readFile(config.pinFile, "utf8")).trim();
  } catch {
    return "";
  }
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // best-effort cleanup
  }
}

async function readBodyCapped(response: Response, maxBytes = MAX_BYTES): Promise<string> {
  const contentLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await cancelBody(response);
    throw new BrainError("Second Brain response too large");
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new BrainError("Second Brain response too large");
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BrainError("Second Brain response too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function clampLimit(limit: number, fallback: number, max: number): number {
  const safe = Number.isFinite(limit) ? Math.trunc(limit) : fallback;
  return Math.min(max, Math.max(1, safe));
}

export function createBrainClient(config: BrainConfig, fetchImpl: typeof fetch = fetch): BrainClient {
  let cookie = "";
  let loginPromise: Promise<void> | undefined;

  async function login(signal?: AbortSignal): Promise<void> {
    const pin = await loadBrainPin(config);
    if (!pin) {
      throw new BrainError(
        "Second Brain PIN not found — set KERN_BRAIN_PIN or create ~/.config/second-brain/auth.pin",
      );
    }
    let res: Response;
    try {
      res = await fetchImpl(`${config.url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ pin }),
        redirect: "error",
        signal: requestSignal(signal),
      });
    } catch (error) {
      throw new BrainError(`Second Brain unreachable at ${config.url}: ${networkMessage(error)}`);
    }
    if (res.status === 429) {
      await cancelBody(res);
      throw new BrainError("Second Brain login rate-limited — try again later");
    }
    if (!res.ok) {
      await cancelBody(res);
      throw new BrainError(`Second Brain login failed (${res.status})`);
    }
    const raw =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [res.headers.get("set-cookie") || ""];
    cookie = raw.map((c) => c.split(";")[0]?.trim() || "").find((c) => c.startsWith("sb_auth=")) || "";
    await cancelBody(res);
    if (!cookie) throw new BrainError("Second Brain login returned no session cookie");
  }

  async function ensureLogin(signal?: AbortSignal): Promise<void> {
    if (cookie) return;
    loginPromise ??= login(signal).finally(() => {
      loginPromise = undefined;
    });
    await loginPromise;
  }

  async function fetchAuthed(pathname: string, signal?: AbortSignal): Promise<Response> {
    await ensureLogin(signal);
    try {
      return await fetchImpl(`${config.url}${pathname}`, {
        headers: { cookie, accept: "application/json" },
        redirect: "error",
        signal: requestSignal(signal),
      });
    } catch (error) {
      throw new BrainError(`Second Brain unreachable at ${config.url}: ${networkMessage(error)}`);
    }
  }

  async function request(pathname: string, signal?: AbortSignal): Promise<unknown> {
    let res = await fetchAuthed(pathname, signal);
    if (res.status === 401) {
      await cancelBody(res);
      cookie = "";
      res = await fetchAuthed(pathname, signal);
    }
    if (!res.ok) {
      let body = "";
      try {
        body = clip(cleanText(await readBodyCapped(res, MAX_ERROR_BYTES)), 160);
      } catch {
        await cancelBody(res);
      }
      throw new BrainError(`Second Brain request failed (${res.status})${body ? `: ${body}` : ""}`);
    }
    const text = await readBodyCapped(res);
    try {
      return JSON.parse(text);
    } catch {
      throw new BrainError("Second Brain returned invalid JSON");
    }
  }

  return {
    config,
    async health(signal) {
      let res: Response;
      try {
        res = await fetchImpl(`${config.url}/api/health`, {
          headers: { accept: "application/json" },
          redirect: "error",
          signal: requestSignal(signal),
        });
      } catch (error) {
        throw new BrainError(`Second Brain unreachable at ${config.url}: ${networkMessage(error)}`);
      }
      if (!res.ok) {
        await cancelBody(res);
        throw new BrainError(`Second Brain health failed (${res.status})`);
      }
      let data: Record<string, unknown>;
      try {
        const parsed = JSON.parse(await readBodyCapped(res));
        if (!isRecord(parsed)) throw new Error("not an object");
        data = parsed;
      } catch (error) {
        if (error instanceof BrainError) throw error;
        throw new BrainError("Second Brain returned invalid JSON");
      }
      return {
        ok: true,
        ...(typeof data.appVersion === "string"
          ? { version: clip(cleanText(data.appVersion), 40) }
          : {}),
      };
    },
    async search(query, limit = 5, signal) {
      const q = query.trim();
      if (!q) throw new BrainError("query is empty");
      if (q.length > MAX_QUERY_LENGTH) {
        throw new BrainError(`query is too long (limit ${MAX_QUERY_LENGTH})`);
      }
      const clamped = clampLimit(limit, 5, 10);
      const data = (await request(
        `/api/search?q=${encodeURIComponent(q)}&limit=${clamped}`,
        signal,
      )) as Record<string, unknown>;
      const results = Array.isArray(data?.results)
        ? (data.results as unknown[]).filter(isRecord)
        : [];
      return { query: typeof data?.query === "string" ? data.query : q, results: results as BrainSearchHit[] };
    },
    async recent(limit = 8, signal) {
      const clamped = clampLimit(limit, 8, 20);
      const data = (await request(`/api/sessions?limit=${clamped}`, signal)) as Record<string, unknown>;
      const sessions = Array.isArray(data?.sessions)
        ? (data.sessions as unknown[]).filter(
            (entry): entry is BrainSessionSummary => isRecord(entry) && typeof entry.id === "string",
          )
        : [];
      return {
        total: Number.isFinite(Number(data?.total))
          ? Number(data.total)
          : sessions.length,
        sessions,
      };
    },
  };
}

function networkMessage(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timed out";
    return error.message;
  }
  return String(error);
}
