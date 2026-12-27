import fs from "node:fs/promises";
import path from "node:path";
import { sanitizeTerminalText, truncate } from "../util/format.ts";
import { resolveWorkspacePath } from "../util/paths.ts";
import { assertPathAllowed, isSensitivePath } from "../util/sensitive.ts";
import { formatSearchOutput, relativeToSearchRoot, walkFiles } from "./search.ts";
import { optionalBoolean, optionalInteger, requireString, type Tool, type ToolResult } from "./types.ts";

const MAX_FILE_BYTES = 1_500_000;
const DEFAULT_RESULTS = 100;
const MAX_RESULTS = 500;
const MAX_LINE_CHARS = 300;

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
}

export const grepTool: Tool = {
  definition: {
    name: "grep",
    description:
      "Search workspace file contents line-by-line with a JavaScript regular expression, or set literal=true for plain text. Use it to locate code or text before reading files. Returns path:line: text matches. Skips .git, node_modules, build/dist dirs, binary files and sensitive credential files by default. Use glob to filter files relative to the search path.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "JavaScript regular expression matched per line" },
        path: {
          type: "string",
          description: "Directory or file to search, relative to the workspace root (default: workspace)",
        },
        glob: {
          type: "string",
          description: "Optional glob filter for file paths relative to the search root (e.g. *.ts or src/**/*.ts)",
        },
        ignore_case: { type: "boolean", description: "Case-insensitive search" },
        literal: {
          type: "boolean",
          description: "Treat pattern as literal text instead of a regular expression",
        },
        max_results: {
          type: "integer",
          minimum: 1,
          maximum: MAX_RESULTS,
          description: `Maximum matched lines to return (default ${DEFAULT_RESULTS})`,
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  async execute(args, ctx): Promise<ToolResult> {
    const pattern = requireString(args, "pattern");
    if (pattern === "") throw new Error("pattern must not be empty");
    const ignoreCase = optionalBoolean(args, "ignore_case") ?? false;
    const literal = optionalBoolean(args, "literal") ?? false;
    const source = literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
    let regex: RegExp;
    try {
      regex = new RegExp(source, ignoreCase ? "i" : "");
    } catch (error) {
      throw new Error(`invalid regex: ${error instanceof Error ? error.message : String(error)}`);
    }
    const globText = optionalString(args, "glob")?.trim() || undefined;
    let glob: Bun.Glob | undefined;
    if (globText) {
      try {
        glob = new Bun.Glob(globText);
      } catch (error) {
        throw new Error(`invalid glob: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const inputPath = optionalString(args, "path")?.trim() || ".";
    const maxResults = optionalInteger(args, "max_results", 1, MAX_RESULTS) ?? DEFAULT_RESULTS;
    const root = await fs.realpath(path.resolve(ctx.cwd));
    const target = await resolveWorkspacePath(ctx.cwd, inputPath);
    const stat = await fs.stat(target);

    const matches: string[] = [];
    let files = 0;
    let skippedSensitive = 0;
    let truncated = false;

    const searchFile = async (full: string, rel: string, relSearch: string): Promise<boolean> => {
      if (ctx.signal?.aborted) throw new Error("aborted");
      if (glob && !glob.match(relSearch)) return true;
      if (!ctx.allowSensitive && isSensitivePath(rel)) {
        skippedSensitive++;
        return true;
      }
      let fileStat;
      try {
        fileStat = await fs.stat(full);
      } catch {
        return true;
      }
      if (!fileStat.isFile() || fileStat.size > MAX_FILE_BYTES) return true;
      let text: string;
      try {
        text = await fs.readFile(full, "utf8");
      } catch {
        return true;
      }
      if (text.includes("\u0000")) return true;
      files++;
      const lines = text.split(/\r?\n/);
      for (let index = 0; index < lines.length; index++) {
        if (ctx.signal?.aborted) throw new Error("aborted");
        const line = lines[index] ?? "";
        if (!regex.test(line)) continue;
        if (matches.length >= maxResults) {
          truncated = true;
          return false;
        }
        matches.push(`${rel}:${index + 1}: ${truncate(sanitizeTerminalText(line), MAX_LINE_CHARS)}`);
      }
      return true;
    };

    if (stat.isFile()) {
      const rel = relativeToSearchRoot(root, target);
      assertPathAllowed(rel, ctx, "grep");
      await searchFile(target, rel, path.posix.basename(rel));
    } else if (stat.isDirectory()) {
      await walkFiles(
        root,
        target,
        async (file) => {
          if (ctx.signal?.aborted) throw new Error("aborted");
          return searchFile(file.full, file.rel, relativeToSearchRoot(target, file.full));
        },
        ctx.signal,
      );
    } else {
      throw new Error(`not a file or directory: ${inputPath}`);
    }

    const notes: string[] = [];
    if (truncated) notes.push(`... stopped after ${matches.length} matches`);
    if (skippedSensitive > 0) {
      notes.push(
        `... skipped ${skippedSensitive} sensitive credential ${skippedSensitive === 1 ? "path" : "paths"} (pass --allow-sensitive to include them)`,
      );
    }
    const content = formatSearchOutput(matches, "No matches found.", notes);
    return {
      content,
      meta: { matches: matches.length, files, truncated, skippedSensitive, ignoreCase, literal },
    };
  },
};
