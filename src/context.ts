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

const AUTO_COMPACT_PERCENT = 85;
const CONTEXT_FULL_PERCENT = 95;

function contextPercent(used: number, limit?: number): number | undefined {
  if (!limit || !Number.isFinite(limit) || limit <= 0) return undefined;
  return Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
}

/** Compact footer/header label for estimated context usage. */
export function formatContextCompact(used: number, limit?: number): string {
  const percent = contextPercent(used, limit);
  if (percent !== undefined) return `ctx ${percent}%`;
  return `ctx ~${formatTokenAmount(Math.max(0, used))}`;
}

export type ContextUsageTone = "warn" | "err";

/**
 * Footer tone for context usage, derived from the same rounded percentage
 * shown in the label: warn at 85% (the auto-compact threshold), err at 95%.
 * Warning is independent of whether auto-compaction is enabled.
 */
export function contextUsageTone(used: number, limit?: number): ContextUsageTone | undefined {
  const percent = contextPercent(used, limit);
  if (percent === undefined) return undefined;
  if (percent >= CONTEXT_FULL_PERCENT) return "err";
  if (percent >= AUTO_COMPACT_PERCENT) return "warn";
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
  return messageCount > 4 && used >= limit * (AUTO_COMPACT_PERCENT / 100);
}
