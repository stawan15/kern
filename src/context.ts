import type { Message, ToolSchema } from "./types.ts";

/** Rough token estimate (about 4 chars per token) for UI budgeting only. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateContextTokens(
  messages: readonly Message[],
  system = "",
  tools: readonly ToolSchema[] = [],
): number {
  return estimateTokens(JSON.stringify({ system, tools, messages }));
}

function formatTokenAmount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const value = tokens / 1_000_000;
    return `${Number.isInteger(value) ? value : value.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const value = tokens / 1_000;
    return `${Number.isInteger(value) ? value : value.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(tokens);
}

export function formatContextUsage(used: number, limit?: number): string {
  const usedText = `~${used.toLocaleString("en-US")} tokens`;
  if (!limit || !Number.isFinite(limit) || limit <= 0) return `${usedText} (estimated)`;
  const percent = Math.min(100, Math.round((used / limit) * 100));
  return `${usedText} / ${formatTokenAmount(limit)} (${percent}%)`;
}

/** Compact footer/header label for estimated context usage. */
export function formatContextCompact(used: number, limit?: number): string {
  if (limit && Number.isFinite(limit) && limit > 0) {
    const percent = Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
    return `ctx ${percent}%`;
  }
  return `ctx ~${formatTokenAmount(Math.max(0, used))}`;
}

export type ContextUsageTone = "warn" | "err";

/** Footer tone for context usage: warn near auto-compact (85%), err near full (95%). */
export function contextUsageTone(used: number, limit?: number): ContextUsageTone | undefined {
  if (!limit || !Number.isFinite(limit) || limit <= 0) return undefined;
  const ratio = used / limit;
  if (ratio >= 0.95) return "err";
  if (ratio >= 0.85) return "warn";
  return undefined;
}

export function hasCompactableHistory(messages: readonly { role: string }[]): boolean {
  const userIndexes: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    if (messages[index]?.role === "user") userIndexes.push(index);
  }
  return (
    userIndexes.length >= 2 &&
    userIndexes[userIndexes.length - 1]! > 0
  );
}

export function shouldAutoCompact(
  used: number,
  limit: number | undefined,
  messageCount: number,
  enabled = true,
): boolean {
  if (!enabled || !limit || !Number.isFinite(limit) || limit <= 0) return false;
  return messageCount > 4 && used >= limit * 0.85;
}
