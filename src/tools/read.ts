import fs from "node:fs/promises";
import { clipTextLength } from "../util/format.ts";
import { resolveWorkspacePath } from "../util/paths.ts";
import { assertWorkspaceFileAllowed } from "../util/sensitive.ts";
import { optionalInteger, requireString, type Tool, type ToolResult } from "./types.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 64_000;
const DEFAULT_LINES = 400;

export const readTool: Tool = {
  definition: {
    name: "read",
    description:
      "Read a UTF-8 text file inside the workspace. Returns numbered lines. Use offset and limit to page through large files; copy exact text from here before editing.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root" },
        offset: { type: "integer", minimum: 1, description: "1-based first line to return (default 1)" },
        limit: { type: "integer", minimum: 1, maximum: 2000, description: "Maximum lines to return (default 400)" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  async execute(args, ctx): Promise<ToolResult> {
    const input = requireString(args, "path");
    const offset = optionalInteger(args, "offset", 1, 1_000_000) ?? 1;
    const limit = optionalInteger(args, "limit", 1, 2000) ?? DEFAULT_LINES;
    const full = await resolveWorkspacePath(ctx.cwd, input);
    await assertWorkspaceFileAllowed(ctx.cwd, full, ctx, "read");

    const stat = await fs.stat(full);
    if (!stat.isFile()) throw new Error(`not a file: ${input}`);
    if (stat.size > MAX_BYTES) throw new Error(`file is too large (${stat.size} bytes): ${input}`);

    const text = await fs.readFile(full, "utf8");
    if (text.includes("\u0000")) throw new Error(`binary file is not readable as text: ${input}`);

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
