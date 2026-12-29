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
    const withEol = (value: string, eol: string) => value.replace(/\r\n|\r|\n/g, eol);

    const countOccurrences = (needle: string) => {
      let count = 0;
      let from = 0;
      for (;;) {
        const found = original.indexOf(needle, from);
        if (found < 0) break;
        count++;
        from = found + needle.length;
      }
      return count;
    };

    let effectiveOld = oldString;
    let effectiveNew = newString;
    let count = countOccurrences(effectiveOld);
    let crlfAdjusted = false;
    if (count === 0) {
      const candidates: Array<{ old: string; next: string; label: string }> = [];
      if (original.includes("\r\n")) {
        const crlfOld = withEol(oldString, "\r\n");
        if (crlfOld !== oldString) {
          candidates.push({ old: crlfOld, next: withEol(newString, "\r\n"), label: "CRLF" });
        }
      } else if (oldString.includes("\r\n")) {
        const lfOld = withEol(oldString, "\n");
        if (lfOld !== oldString) {
          candidates.push({ old: lfOld, next: withEol(newString, "\n"), label: "LF" });
        }
      }
      for (const candidate of candidates) {
        const candidateCount = countOccurrences(candidate.old);
        if (candidateCount > 0) {
          effectiveOld = candidate.old;
          effectiveNew = candidate.next;
          count = candidateCount;
          crlfAdjusted = true;
          break;
        }
      }
    }
    if (count === 0) {
      const eolHint = original.includes("\r\n")
        ? " The file uses CRLF line endings; include the same line breaks or try matching fewer lines."
        : "";
      throw new Error(
        `old_string was not found in ${input}. Read the file again and copy the exact text (including whitespace).${eolHint}`,
      );
    }
    if (count > 1 && !replaceAll) {
      throw new Error(`old_string occurs ${count} times in ${input}; make it unique or set replace_all`);
    }

    const first = original.indexOf(effectiveOld);
    const updated = replaceAll
      ? original.split(effectiveOld).join(effectiveNew)
      : original.slice(0, first) + effectiveNew + original.slice(first + effectiveOld.length);
    if (ctx.signal?.aborted) throw new Error("aborted");
    await fs.writeFile(full, updated, "utf8");

    const removed = oldString.split("\n").length;
    const added = newString.split("\n").length;
    const replaced = replaceAll ? count : 1;
    return {
      content: `Edited ${input}: replaced ${replaced} ${replaced === 1 ? "occurrence" : "occurrences"} (+${added} -${removed}).${crlfAdjusted ? " Matched CRLF line endings." : ""}`,
      meta: { added, removed, replaced, ...(crlfAdjusted ? { crlfAdjusted: true } : {}) },
    };
  },
};
