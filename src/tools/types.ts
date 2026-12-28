import type { Mode, ToolSchema } from "../types.ts";
import type { BrainClient } from "../brain.ts";

import type { AskUser } from "./question.ts";

export interface ToolContext {
  cwd: string;
  mode: Mode;
  signal?: AbortSignal;
  /** Configured provider secret values that must not leak to child processes. */
  secrets?: string[];
  /** Explicit permission to read/edit sensitive credential-like paths. */
  allowSensitive?: boolean;
  /** Run bash inside the platform sandbox (opt-in). */
  sandbox?: boolean;
  /** Ask the user a structured question when the interface supports it. */
  askUser?: AskUser;
  /** Opt-in Second Brain client for read-only brain_search recall. */
  brain?: BrainClient;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  meta?: Record<string, unknown>;
}

export interface Tool {
  definition: ToolSchema;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
}

export function optionalInteger(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`${key} must be an integer`);
  }
  if (value < min || value > max) throw new Error(`${key} must be between ${min} and ${max}`);
  return value;
}

export function optionalBoolean(
  args: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  return value;
}
