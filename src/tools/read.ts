import fs from "node:fs/promises";
import path from "node:path";
import { clipTextLength } from "../util/format.ts";
import { resolveWorkspacePath } from "../util/paths.ts";
import { assertWorkspaceFileAllowed, isSensitivePath } from "../util/sensitive.ts";
import { optionalInteger, requireString, type Tool, type ToolResult } from "./types.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 64_000;
const DEFAULT_LINES = 400;

export const readTool: Tool = {
  definition: {
    name: "read",
    description:
      "Read a UTF-8 text file inside the workspace, or list a directory. Text files return numbered lines. Use offset and limit to page through large files or directories; copy exact text from here before editing.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root" },
        offset: {
          type: "integer",
          minimum: 1,
          maximum: 1_000_000,
          description: "1-based first line to return (default 1)",
        },
        limit: { type: "integer", minimum: 1, maximum: 2000, description: "Maximum lines to return (default 400)" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  async execute(args, ctx): Promise<ToolResult> {
    if (ctx.signal?.aborted) throw new Error("aborted");
    const input = requireString(args, "path");
    const offset = optionalInteger(args, "offset", 1, 1_000_000) ?? 1;
    const limit = optionalInteger(args, "limit", 1, 2000) ?? DEFAULT_LINES;
    const full = await resolveWorkspacePath(ctx.cwd, input);
    await assertWorkspaceFileAllowed(ctx.cwd, full, ctx, "read");
    if (ctx.signal?.aborted) throw new Error("aborted");

    const stat = await fs.stat(full);
    if (ctx.signal?.aborted) throw new Error("aborted");
    if (stat.isDirectory()) {
      const entries = (await fs.readdir(full, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      const root = await fs.realpath(ctx.cwd);
      const visible: string[] = [];
      let skippedSensitive = 0;
      for (const entry of entries) {
        const entryFull = path.join(full, entry.name);
        const rel = path.relative(root, entryFull).split(path.sep).join("/");
        if (!ctx.allowSensitive && isSensitivePath(rel)) {
          skippedSensitive++;
          continue;
        }
        visible.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
      }
      const total = visible.length;
      const shown = visible.slice(offset - 1, offset - 1 + limit);
      const notes: string[] = [];
      if (shown.length < total && offset - 1 < total) {
        notes.push(`... showing ${shown.length} of ${total} entries`);
      }
      if (skippedSensitive > 0) {
        notes.push(
          `... skipped ${skippedSensitive} sensitive credential ${skippedSensitive === 1 ? "entry" : "entries"} (pass --allow-sensitive to include them)`,
        );
      }
      let body =
        shown.length > 0
          ? `directory ${input} (${total} entries):\n${shown.join("\n")}`
          : offset - 1 >= total && total > 0
            ? `(no entries at offset ${offset}; directory has ${total} entries)`
            : `(empty directory: ${input})`;
      const notesText = notes.length > 0 ? `\n${notes.join("\n")}` : "";
      const marker = "\n... output truncated (narrow with offset/limit)";
      if (body.length + notesText.length > MAX_OUTPUT_CHARS) {
        // Reserve room for paging/sensitive notes so they survive clipping.
        const budget = Math.max(1, MAX_OUTPUT_CHARS - notesText.length - marker.length);
        body = clipTextLength(body, budget) + marker;
      }
      const content = body + notesText;
      return {
        content,
        meta: { entries: total, shown: shown.length, ...(skippedSensitive > 0 ? { skippedSensitive } : {}) },
      };
    }
    if (!stat.isFile()) throw new Error(`not a file or directory: ${input}`);
    if (stat.size > MAX_BYTES) throw new Error(`file is too large (${stat.size} bytes): ${input}`);

    const rawText = await fs.readFile(full, "utf8");
    if (ctx.signal?.aborted) throw new Error("aborted");
    if (rawText.includes("\u0000")) throw new Error(`binary file is not readable as text: ${input}`);

    // Normalize CRLF for display; edit() matches CRLF files transparently.
    const text = rawText.replace(/\r\n/g, "\n");
    const lines = text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const start = offset - 1;
    const shown = lines.slice(start, start + limit);
    if (shown.length === 0 && lines.length > 0) {
      return { content: `(no lines at offset ${offset}; file has ${lines.length} lines)`, meta: { lines: lines.length, shown: 0 } };
    }
    const width = String(Math.max(offset + shown.length - 1, 1)).length;
    let content =
      shown
        .map((line, index) => `${String(offset + index).padStart(width, " ")}| ${line}`)
        .join("\n") || "(empty file)";
    if (content.length > MAX_OUTPUT_CHARS) {
      const kept = clipTextLength(content, MAX_OUTPUT_CHARS);
      content = kept + `\n... output truncated (${content.length} chars; narrow with offset/limit)`;
    }
    return { content, meta: { lines: lines.length, shown: shown.length } };
  },
};
