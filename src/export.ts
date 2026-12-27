import fs from "node:fs/promises";
import path from "node:path";
import type { Message } from "./types.ts";
import { redactSecrets, sanitizeTerminalText } from "./util/format.ts";
import { resolveWorkspacePath } from "./util/paths.ts";
import { assertWorkspaceFileAllowed } from "./util/sensitive.ts";

export interface TranscriptExportOptions {
  cwd: string;
  messages: readonly Message[];
  secrets?: readonly string[];
  /** Optional workspace-relative target path. */
  target?: string;
  sessionId?: string;
  provider?: string;
  model?: string;
  allowSensitive?: boolean;
  now?: Date;
}

export interface TranscriptExportResult {
  /** Workspace-relative path using forward slashes. */
  path: string;
  /** Absolute filesystem path. */
  fullPath: string;
  bytes: number;
  messages: number;
}

export function transcriptToMarkdown(
  messages: readonly Message[],
  meta: {
    secrets?: readonly string[];
    sessionId?: string;
    provider?: string;
    model?: string;
    cwd?: string;
    now?: Date;
  } = {},
): string {
  const secrets = meta.secrets ?? [];
  const clean = (value: string) => sanitizeTerminalText(redactSecrets(value, secrets));
  const now = meta.now ?? new Date();
  const lines: string[] = [
    "# Kern transcript",
    "",
    `- Exported: ${now.toISOString()}`,
    `- Session: ${clean(meta.sessionId ?? "none")}`,
    `- Provider / model: ${clean([meta.provider, meta.model].filter(Boolean).join(" / ") || "unknown")}`,
    `- Workspace: ${clean(meta.cwd ?? "")}`,
    `- Messages: ${messages.length}`,
    "",
  ];

  const codeBlock = (content: string, lang = "text") => {
    const longest = Math.max(0, ...[...content.matchAll(/`+/g)].map((match) => match[0].length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    return [`${fence}${lang}`, content, fence];
  };

  for (const message of messages) {
    if (message.role === "user") {
      lines.push("## User", "", clean(message.content), "");
    } else if (message.role === "assistant") {
      lines.push("## Assistant", "");
      if (message.content.trim()) lines.push(clean(message.content), "");
      for (const call of message.toolCalls ?? []) {
        lines.push(`- Tool call \`${clean(call.name)}\`: \`${clean(call.arguments)}\``);
      }
      if (message.toolCalls && message.toolCalls.length > 0) lines.push("");
    } else if (message.role === "tool") {
      const state = message.isError ? "error" : "ok";
      lines.push(`## Tool result: \`${clean(message.toolName ?? "tool")}\` (${state})`, "");
      lines.push(...codeBlock(clean(message.content)), "");
    }
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

function safeFilenamePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

export async function exportTranscript(
  options: TranscriptExportOptions,
): Promise<TranscriptExportResult> {
  const now = options.now ?? new Date();
  const defaultName = (() => {
    const id = options.sessionId ? safeFilenamePart(options.sessionId) : "";
    if (id) return `kern-transcript-${id}.md`;
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    return `kern-transcript-${stamp}.md`;
  })();
  const requested = options.target?.trim() || defaultName;
  if (requested.includes("\u0000")) throw new Error("export path must not contain NUL bytes");
  const fullPath = await resolveWorkspacePath(options.cwd, requested);
  await assertWorkspaceFileAllowed(
    options.cwd,
    fullPath,
    {
      cwd: options.cwd,
      mode: "auto",
      ...(options.allowSensitive ? { allowSensitive: true } : {}),
    },
    "export",
  );
  const root = await fs.realpath(options.cwd);
  const relative = path.relative(root, fullPath).split(path.sep).join("/");
  if (!relative || relative.startsWith("..")) throw new Error("export path is outside the workspace");
  const markdown = transcriptToMarkdown(options.messages, {
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.model ? { model: options.model } : {}),
    cwd: options.cwd,
    now,
  });
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, markdown, { encoding: "utf8", mode: 0o600 });
  return {
    path: relative,
    fullPath,
    bytes: Buffer.byteLength(markdown, "utf8"),
    messages: options.messages.length,
  };
}
