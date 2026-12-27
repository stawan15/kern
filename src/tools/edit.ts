import fs from "node:fs/promises";
import { resolveWorkspacePath } from "../util/paths.ts";
import { assertWorkspaceFileAllowed } from "../util/sensitive.ts";
import { requireString, type Tool, type ToolResult } from "./types.ts";

const MAX_BYTES = 2 * 1024 * 1024;

export const editTool: Tool = {
  definition: {
    name: "edit",
    description:
      "Replace an exact string in an existing workspace file. Read the file first and copy old_string exactly (including whitespace); it must occur exactly once unless replace_all is true.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root" },
        old_string: { type: "string", description: "Exact text to replace" },
        new_string: { type: "string", description: "Replacement text" },
        replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring one" },
      },
      required: ["path", "old_string", "new_string"],
      additionalProperties: false,
    },
  },
  async execute(args, ctx): Promise<ToolResult> {
    const input = requireString(args, "path");
    const oldString = requireString(args, "old_string");
    const newString = requireString(args, "new_string");
    const replaceAll = args.replace_all === true;
    if (oldString === "") throw new Error("old_string must not be empty");

    const full = await resolveWorkspacePath(ctx.cwd, input);
    await assertWorkspaceFileAllowed(ctx.cwd, full, ctx, "edit");
    const stat = await fs.stat(full);
    if (!stat.isFile()) throw new Error(`not a file: ${input}`);
    if (stat.size > MAX_BYTES) throw new Error(`file is too large (${stat.size} bytes): ${input}`);
    const original = await fs.readFile(full, "utf8");

    let count = 0;
    let from = 0;
    for (;;) {
      const found = original.indexOf(oldString, from);
      if (found < 0) break;
      count++;
      from = found + oldString.length;
    }
    if (count === 0) {
      throw new Error(
        `old_string was not found in ${input}. Read the file again and copy the exact text (including whitespace).`,
      );
    }
    if (count > 1 && !replaceAll) {
      throw new Error(`old_string occurs ${count} times in ${input}; make it unique or set replace_all`);
    }

    const updated = replaceAll
      ? original.split(oldString).join(newString)
      : original.slice(0, original.indexOf(oldString)) +
        newString +
        original.slice(original.indexOf(oldString) + oldString.length);
    if (ctx.signal?.aborted) throw new Error("aborted");
    await fs.writeFile(full, updated, "utf8");

    const removed = oldString.split("\n").length;
    const added = newString.split("\n").length;
    const replaced = replaceAll ? count : 1;
    return {
      content: `Edited ${input}: replaced ${replaced} ${replaced === 1 ? "occurrence" : "occurrences"} (+${added} -${removed}).`,
      meta: { added, removed, replaced },
    };
  },
};
