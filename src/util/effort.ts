import type { Effort } from "../types.ts";

/** Parses a user/env effort value; returns "off" for disabled/empty and undefined when invalid. */
export function parseEffort(value: string): Effort | "off" | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "" || normalized === "off" || normalized === "none") return "off";
  if (normalized === "low" || normalized === "medium" || normalized === "high") return normalized;
  return undefined;
}
