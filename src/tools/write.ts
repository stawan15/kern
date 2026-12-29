import fs from "node:fs/promises";
import path from "node:path";
import { resolveWorkspacePath } from "../util/paths.ts";
import { assertWorkspaceFileAllowed } from "../util/sensitive.ts";
import { requireString, type Tool, type ToolResult } from "./types.ts";
import { buildSideBySideDiff } from "./diff.ts";

export const writeTool: Tool = {
  definition: {
    name: "write",
    description:
      "Create or replace a UTF-8 text file inside the workspace, creating parent directories as needed. Use edit instead for focused changes to an existing file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root" },
        content: { type: "string", description: "Full file contents" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  async execute(args, ctx): Promise<ToolResult> {
    const input = requireString(args, "path");
    const content = requireString(args, "content");
    const full = await resolveWorkspacePath(ctx.cwd, input);
    await assertWorkspaceFileAllowed(ctx.cwd, full, ctx, "write");

    if (ctx.signal?.aborted) throw new Error("aborted");
    let previous = "";
    try {
      const existing = await fs.stat(full);
      if (existing.isFile() && existing.size <= 2 * 1024 * 1024) {
        previous = await fs.readFile(full, "utf8");
      }
    } catch {
      // New file or unreadable previous content: still show the new lines.
    }
    await fs.mkdir(path.dirname(full), { recursive: true });
    if (ctx.signal?.aborted) throw new Error("aborted");
    await fs.writeFile(full, content, "utf8");

    const lines = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
    const diff = buildSideBySideDiff(input, previous, content);
    return {
      content: `Wrote ${input} (${lines} ${lines === 1 ? "line" : "lines"}).`,
      meta: { lines, diff },
    };
  },
};
