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
  const secrets = (meta.secrets ?? []).flatMap((value) => {
    const sanitized = sanitizeTerminalText(value);
    return sanitized && sanitized !== value ? [value, sanitized] : [value];
  });
  // Sanitize before redacting so escape sequences inside a secret cannot
  // reassemble it after redaction, then match both raw and sanitized secrets.
  const clean = (value: string) => redactSecrets(sanitizeTerminalText(value), secrets);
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
  const inlineCode = (value: string) => {
    // Inline code spans cannot contain blank content or line breaks cleanly.
    const text = value.replace(/\r?\n/g, " ");
    if (!text) return '`""`';
    const runs = [...text.matchAll(/`+/g)].map((match) => match[0].length);
    const longest = runs.length > 0 ? Math.max(...runs) : 0;
    const fence = "`".repeat(longest + 1);
    const pad =
      text.startsWith("`") || text.endsWith("`") || text.startsWith(" ") || text.endsWith(" ")
        ? " "
        : "";
    return `${fence}${pad}${text}${pad}${fence}`;
  };

  for (const message of messages) {
    if (message.role === "user") {
      lines.push("## User", "", clean(message.content), "");
    } else if (message.role === "assistant") {
      lines.push("## Assistant", "");
      if (message.content.trim()) lines.push(clean(message.content), "");
      for (const call of message.toolCalls ?? []) {
        lines.push(
          `- Tool call ${inlineCode(clean(call.name))}: ${inlineCode(clean(call.arguments))}`,
        );
      }
      if (message.toolCalls && message.toolCalls.length > 0) lines.push("");
    } else if (message.role === "tool") {
      const state = message.isError ? "error" : "ok";
      lines.push(
        `## Tool result: ${inlineCode(clean(message.toolName ?? "tool"))} (${state})`,
        "",
      );
      lines.push(...codeBlock(clean(message.content)), "");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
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
  const relativeNative = path.relative(root, fullPath);
  if (!relativeNative) throw new Error("export path must not be the workspace root");
  if (
    relativeNative === ".." ||
    relativeNative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeNative)
  ) {
    throw new Error("export path is outside the workspace");
  }
  const relative = relativeNative.split(path.sep).join("/");
  const markdown = transcriptToMarkdown(options.messages, {
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.model ? { model: options.model } : {}),
    cwd: options.cwd,
    now,
  });
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  if (process.platform === "win32") {
    // Windows mode bits are best-effort metadata (not NTFS read ACLs) and
    // Bun's ftruncate on an append handle returns EPERM; write normally and
    // do not fail an already-written export if chmod is unsupported.
    await fs.writeFile(fullPath, markdown, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(fullPath, 0o600).catch(() => {});
  } else {
    // Open without truncating, tighten permissions before writing, and only
    // then replace the contents so an overwrite never exposes the transcript
    // under broader permissions and a chmod failure leaves the old file intact.
    const handle = await fs.open(fullPath, "a", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.truncate(0);
      await handle.writeFile(markdown, { encoding: "utf8" });
    } finally {
      await handle.close();
    }
  }
  return {
    path: relative,
    fullPath,
    bytes: Buffer.byteLength(markdown, "utf8"),
    messages: options.messages.length,
  };
}
