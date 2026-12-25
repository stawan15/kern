import type { RetryInfo } from "../types.ts";

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}m${String(whole % 60).padStart(2, "0")}s`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function plural(n: number, noun: string): string {
  return `${n} ${n === 1 ? noun : `${noun}s`}`;
}

export function firstLine(s: string): string {
  const line = s.split("\n")[0] ?? "";
  return line.replace(/\s+$/, "");
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemes(text: string): string[] {
  return Array.from(graphemeSegmenter.segment(text), (entry) => entry.segment);
}

/** Keeps complete grapheme clusters within a UTF-16 code-unit budget. */
export function clipTextLength(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  let out = "";
  for (const part of graphemeSegmenter.segment(text)) {
    if (out.length + part.segment.length > maxLength) break;
    out += part.segment;
  }
  return out;
}

export function truncate(s: string, max: number): string {
  if (max <= 0) return "";
  const parts = graphemes(s);
  if (parts.length <= max) return s;
  if (max <= 3) return ".".repeat(max);
  return parts.slice(0, max - 3).join("") + "...";
}

function sliceUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const ch of graphemes(text)) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

export function clipLines(s: string, maxLines: number, maxBytes: number): string {
  const totalBytes = Buffer.byteLength(s, "utf8");
  let out = s;
  if (totalBytes > maxBytes) {
    out = sliceUtf8(out, maxBytes) + `\n... output truncated (${totalBytes} bytes)`;
  }
  const lines = out.split("\n");
  if (lines.length > maxLines) {
    return lines.slice(0, maxLines).join("\n") + `\n... ${lines.length - maxLines} more lines`;
  }
  return out;
}

/**
 * Removes terminal escape sequences and control characters from untrusted
 * text (model output, tool arguments, provider errors) while preserving
 * newlines, tabs and all printable Unicode (Thai, emoji, SARA AM, ...).
 */
export function sanitizeTerminalText(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[ -/]*[0-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function formatRetryNotice(info: RetryInfo): string {
  const delay = info.delayMs >= 1000 ? `${(info.delayMs / 1000).toFixed(1)}s` : `${info.delayMs}ms`;
  const reason = sanitizeTerminalText(info.reason).replace(/\s+/g, " ").trim() || "request failed";
  const label = info.status === 429 && !/rate limit/i.test(reason) ? `${reason} rate limited` : reason;
  return `retry ${info.attempt}/${info.maxRetries} in ${delay} (${label})`;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
