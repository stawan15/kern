import fs from "node:fs/promises";
import { resolveWorkspacePath } from "../util/paths.ts";
import { assertWorkspaceFileAllowed } from "../util/sensitive.ts";
import { requireString, type Tool, type ToolResult } from "./types.ts";
import { buildSideBySideDiff } from "./diff.ts";

const MAX_BYTES = 2 * 1024 * 1024;

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n|\r|\n/g, "\n");
}

function withLineEndings(value: string, eol: string): string {
  return normalizeNewlines(value).replace(/\n/g, eol);
}

/** Builds a canonical LF string plus a boundary map back to original offsets. */
function canonicalize(original: string): { text: string; boundary: number[] } {
  let text = "";
  const boundary: number[] = [];
  for (let index = 0; index < original.length; index++) {
    boundary.push(index);
    if (original[index] === "\r" && original[index + 1] === "\n") {
      text += "\n";
      index++;
    } else {
      text += original[index];
    }
  }
  boundary.push(original.length);
  return { text, boundary };
}

function endingLabel(original: string): string | undefined {
  const hasCRLF = original.includes("\r\n");
  const bareLF = /(^|[^\r])\n/.test(original);
  if (hasCRLF && !bareLF) return "CRLF";
  if (!hasCRLF) return "LF";
  return undefined;
}

function eolForMatch(original: string, start: number, matchedOriginal: string): string {
  if (matchedOriginal.includes("\r\n")) return "\r\n";
  if (/(^|[^\r])\n/.test(matchedOriginal)) return "\n";
  const crlf = original.indexOf("\r\n", start);
  const lf = original.indexOf("\n", start);
  if (crlf >= 0 && (lf < 0 || lf === crlf + 1)) return "\r\n";
  if (lf >= 0) return "\n";
  return original.includes("\r\n") ? "\r\n" : "\n";
}

export const editTool: Tool = {
  definition: {
    name: "edit",
    description:
      "Replace an exact string in an existing workspace file. Read the file first and copy old_string exactly (including whitespace); it must occur exactly once unless replace_all is true. CRLF/LF line endings are matched transparently and the file's line endings are preserved.",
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

    const canonicalOld = normalizeNewlines(oldString);
    const canonicalNew = normalizeNewlines(newString);
    const { text, boundary } = canonicalize(original);
    const matches: number[] = [];
    let from = 0;
    for (;;) {
      const found = text.indexOf(canonicalOld, from);
      if (found < 0) break;
      matches.push(found);
      from = found + canonicalOld.length;
    }
    if (matches.length === 0) {
      const label = endingLabel(original);
      const eolHint = label
        ? ` The file uses ${label} line endings; include the same line breaks or try matching fewer lines.`
        : " The file has mixed line endings; include the exact line breaks or try matching fewer lines.";
      throw new Error(
        `old_string was not found in ${input}. Read the file again and copy the exact text (including whitespace).${eolHint}`,
      );
    }
    if (matches.length > 1 && !replaceAll) {
      throw new Error(
        `old_string occurs ${matches.length} times in ${input}; make it unique or set replace_all`,
      );
    }
    if (ctx.signal?.aborted) throw new Error("aborted");

    const label = endingLabel(original);
    const adjusted =
      original !== text ||
      oldString !== canonicalOld ||
      newString !== canonicalNew;
    const replacements = replaceAll ? matches : [matches[0]!];
    let updated = "";
    let cursor = 0;
    for (const matchStart of replacements) {
      const matchEnd = matchStart + canonicalOld.length;
      const originalStart = boundary[matchStart] ?? original.length;
      const originalEnd = boundary[matchEnd] ?? original.length;
      const matchedOriginal = original.slice(originalStart, originalEnd);
      const eol = eolForMatch(original, originalStart, matchedOriginal);
      const replacement = withLineEndings(canonicalNew, eol);
      updated += original.slice(cursor, originalStart) + replacement;
      cursor = originalEnd;
    }
    updated += original.slice(cursor);
    await fs.writeFile(full, updated, "utf8");

    const removed = canonicalOld.split("\n").length;
    const added = canonicalNew.split("\n").length;
    const replaced = replacements.length;
    const suffix = adjusted
      ? label
        ? ` Matched ${label} line endings.`
        : " Normalized mixed line endings."
      : "";
    const diff = buildSideBySideDiff(input, original, updated);
    return {
      content: `Edited ${input}: replaced ${replaced} ${replaced === 1 ? "occurrence" : "occurrences"} (+${added} -${removed}).${suffix}`,
      meta: {
        added,
        removed,
        replaced,
        diff,
        ...(adjusted ? { crlfAdjusted: true } : {}),
        ...(adjusted && label ? { lineEndings: label } : {}),
      },
    };
  },
};
