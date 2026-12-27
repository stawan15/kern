import fs from "node:fs/promises";
import path from "node:path";
import { resolveWorkspacePath } from "../util/paths.ts";
import { assertWorkspaceFileAllowed } from "../util/sensitive.ts";
import { requireString, type Tool, type ToolResult } from "./types.ts";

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
    await fs.mkdir(path.dirname(full), { recursive: true });
    if (ctx.signal?.aborted) throw new Error("aborted");
    await fs.writeFile(full, content, "utf8");

    const lines = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
    return {
      content: `Wrote ${input} (${lines} ${lines === 1 ? "line" : "lines"}).`,
      meta: { lines },
    };
  },
};
