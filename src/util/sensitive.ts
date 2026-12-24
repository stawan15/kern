import fs from "node:fs/promises";
import path from "node:path";
import type { ToolContext } from "../tools/types.ts";

const SENSITIVE_NAMES = new Set([".netrc", ".npmrc", ".pypirc", "credentials"]);
const PUBLIC_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template"]);
const SENSITIVE_DIRS = new Set([".ssh", ".aws", ".gnupg"]);

/** True for credential-like workspace paths; public examples are allowed. */
export function isSensitivePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const base = (segments[segments.length - 1] ?? "").toLowerCase();
  if (PUBLIC_EXAMPLES.has(base)) return false;
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (/^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.|$)/.test(base)) return true;
  if (/\.(?:pem|key|p12|pfx)$/i.test(base)) return true;
  if (SENSITIVE_NAMES.has(base)) return true;
  return segments.some((segment) => SENSITIVE_DIRS.has(segment.toLowerCase()));
}

export function assertPathAllowed(relPath: string, ctx: ToolContext, tool: string): void {
  if (ctx.allowSensitive) return;
  if (!isSensitivePath(relPath)) return;
  throw new Error(
    `${tool}: ${relPath} is a sensitive credential path and is blocked by default. Pass --allow-sensitive (or set KERN_ALLOW_SENSITIVE=1) to allow it.`,
  );
}

export async function assertWorkspaceFileAllowed(
  cwd: string,
  full: string,
  ctx: ToolContext,
  tool: string,
): Promise<void> {
  if (ctx.allowSensitive) return;
  const root = await fs.realpath(cwd);
  const rel = path.relative(root, full).split(path.sep).join("/");
  assertPathAllowed(rel, ctx, tool);
}
