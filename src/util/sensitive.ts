import fs from "node:fs/promises";
import path from "node:path";
import type { ToolContext } from "../tools/types.ts";

const SENSITIVE_NAMES = new Set([
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".htpasswd",
  ".envrc",
  ".pgpass",
  ".dockercfg",
  ".vault-token",
  ".s3cfg",
  "credentials",
  "credentials.json",
  "application_default_credentials.json",
  "auth.pin",
]);
const PUBLIC_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template"]);
const SENSITIVE_DIRS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".docker",
  ".kube",
  ".azure",
  ".gcloud",
]);

/** True for credential-like workspace paths; public examples are allowed outside sensitive dirs. */
export function isSensitivePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((segment) => SENSITIVE_DIRS.has(segment.toLowerCase()))) return true;
  const lowerSegments = segments.map((segment) => segment.toLowerCase());
  if (lowerSegments.some((segment, index) => segment === ".config" && lowerSegments[index + 1] === "second-brain")) {
    return true;
  }
  if (
    segments
      .slice(0, -1)
      .some((segment) => {
        const lower = segment.toLowerCase();
        return lower === ".env" || lower.startsWith(".env.");
      })
  ) {
    return true;
  }
  const base = (segments[segments.length - 1] ?? "").toLowerCase();
  if (PUBLIC_EXAMPLES.has(base)) return false;
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:[._-]|$)/.test(base)) return true;
  if (/\.(?:pem|key|p12|pfx|p8|jks|keystore|ppk)$/i.test(base)) return true;
  if (/credentials\.json$/.test(base)) return true;
  return SENSITIVE_NAMES.has(base);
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
