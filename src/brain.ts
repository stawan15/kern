import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { ConfigError } from "./providers/index.ts";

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
  health(): Promise<{ ok: boolean; version?: string }>;
  search(query: string, limit?: number): Promise<BrainSearchResult>;
  recent(limit?: number): Promise<BrainRecentResult>;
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
  const allowRemote = enabledFlag(env.KERN_BRAIN_ALLOW_REMOTE);
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) && !allowRemote) {
    throw new ConfigError(
      `KERN_BRAIN_URL must be loopback (localhost/127.0.0.1) unless KERN_BRAIN_ALLOW_REMOTE=1 is set`,
    );
  }
  const pin = (env.KERN_BRAIN_PIN || "").trim();
  const pinFile =
    env.KERN_BRAIN_PIN_FILE || path.join(homedir(), ".config", "second-brain", "auth.pin");
  const url = parsed.toString().replace(/\/+$/, "");
  return { url, ...(pin ? { pin } : {}), pinFile, allowRemote };
}

function cleanText(value: unknown): string {
  return String(value ?? "")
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
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, Math.max(1, max - 1)).join("") + "…";
}

function fmtWhen(ms: unknown): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "unknown date";
  return new Date(n).toISOString().replace("T", " ").slice(0, 16) + "Z";
}

export function brainSessionLink(baseUrl: string, id: string): string {
  return `${baseUrl}/#/s/${encodeURIComponent(id)}`;
}

export function formatBrainSearchLines(baseUrl: string, result: BrainSearchResult): string[] {
  const lines: string[] = [`Second Brain search: "${clip(result.query, 80)}" (${result.results.length} result${result.results.length === 1 ? "" : "s"})`];
  for (const r of result.results.slice(0, 8)) {
    const snippet = clip(cleanText(r.snippet), 200);
    if (r.kind === "wiki" || r.wiki) {
      lines.push(`- [wiki] ${clip(cleanText(r.topic), 40)} · ${clip(cleanText(r.sessionTitle), 90)} — ${snippet}`);
      lines.push(`  open: ${baseUrl}/#/wiki?path=${encodeURIComponent(String(r.path || ""))}`);
    } else {
      const tool = r.toolName ? ` [${r.toolName}]` : "";
      lines.push(
        `- [${cleanText(r.kind) || "session"}]${tool} ${clip(cleanText(r.sessionTitle) || "(untitled)", 90)} — ${cleanText(r.directory)} — ${fmtWhen(r.timeUpdated)}`,
      );
      if (snippet) lines.push(`  ${snippet}`);
      if (r.sessionId) lines.push(`  open: ${brainSessionLink(baseUrl, String(r.sessionId))}`);
    }
  }
  return lines;
}

export function formatBrainRecentLines(baseUrl: string, result: BrainRecentResult): string[] {
  const lines: string[] = [`Second Brain recent sessions (${result.sessions.length} of ${result.total})`];
  for (const s of result.sessions.slice(0, 10)) {
    lines.push(
      `- [${fmtWhen(s.time_updated)}] ${clip(cleanText(s.title) || "(untitled)", 90)} — ${cleanText(s.directory)} — ${cleanText(s.agent) || "agent"}${s.model_id ? `/${cleanText(s.model_id)}` : ""} — ${Number(s.tool_calls) || 0} tools — id: ${cleanText(s.id)}`,
    );
    lines.push(`  open: ${brainSessionLink(baseUrl, String(s.id))}`);
  }
  return lines;
}

export function createBrainClient(config: BrainConfig, fetchImpl: typeof fetch = fetch): BrainClient {
  let cookie = "";
  let loginPromise: Promise<void> | undefined;

  async function readPin(): Promise<string> {
    if (config.pin) return config.pin;
    try {
      return (await readFile(config.pinFile, "utf8")).trim();
    } catch {
      return "";
    }
  }

  async function login(): Promise<void> {
    const pin = await readPin();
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
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new BrainError(`Second Brain unreachable at ${config.url}: ${networkMessage(error)}`);
    }
    if (res.status === 429) throw new BrainError("Second Brain login rate-limited — try again later");
    if (!res.ok) throw new BrainError(`Second Brain login failed (${res.status})`);
    const raw =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [res.headers.get("set-cookie") || ""];
    cookie = raw.map((c) => c.split(";")[0]?.trim() || "").find((c) => c.startsWith("sb_auth=")) || "";
    if (!cookie) throw new BrainError("Second Brain login returned no session cookie");
  }

  async function request(pathname: string): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!cookie) {
        loginPromise ??= login().finally(() => {
          loginPromise = undefined;
        });
        await loginPromise;
      }
      let res: Response;
      try {
        res = await fetchImpl(`${config.url}${pathname}`, {
          headers: { cookie, accept: "application/json" },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        throw new BrainError(`Second Brain unreachable at ${config.url}: ${networkMessage(error)}`);
      }
      if (res.status === 401 && attempt === 0) {
        cookie = "";
        continue;
      }
      if (!res.ok) {
        const body = clip(cleanText(await res.text().catch(() => "")), 160);
        throw new BrainError(`Second Brain request failed (${res.status})${body ? `: ${body}` : ""}`);
      }
      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > MAX_BYTES) {
        throw new BrainError("Second Brain response too large");
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new BrainError("Second Brain returned invalid JSON");
      }
    }
    throw new BrainError("Second Brain authentication failed");
  }

  return {
    config,
    async health() {
      try {
        let res: Response;
        try {
          res = await fetchImpl(`${config.url}/api/health`, {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
        } catch (error) {
          throw new BrainError(`Second Brain unreachable at ${config.url}: ${networkMessage(error)}`);
        }
        if (!res.ok) throw new BrainError(`Second Brain health failed (${res.status})`);
        const data = (await res.json()) as Record<string, unknown>;
        return { ok: true, ...(typeof data.appVersion === "string" ? { version: data.appVersion } : {}) };
      } catch (error) {
        throw error instanceof BrainError ? error : new BrainError(networkMessage(error));
      }
    },
    async search(query: string, limit = 5) {
      const q = query.trim();
      if (!q) throw new BrainError("query is empty");
      const clamped = Math.min(10, Math.max(1, Math.trunc(limit)));
      const data = (await request(
        `/api/search?q=${encodeURIComponent(q)}&limit=${clamped}`,
      )) as Record<string, unknown>;
      const results = Array.isArray(data?.results) ? (data.results as BrainSearchHit[]) : [];
      return { query: typeof data?.query === "string" ? data.query : q, results };
    },
    async recent(limit = 8) {
      const clamped = Math.min(20, Math.max(1, Math.trunc(limit)));
      const data = (await request(`/api/sessions?limit=${clamped}`)) as Record<string, unknown>;
      const sessions = Array.isArray(data?.sessions) ? (data.sessions as BrainSessionSummary[]) : [];
      return { total: Number(data?.total ?? sessions.length) || sessions.length, sessions };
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
