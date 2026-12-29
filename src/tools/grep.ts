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
const READ_CONCURRENCY = 8;
const MODES = ["content", "files", "count"] as const;
type GrepMode = (typeof MODES)[number];

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
}

interface FileEntry {
  full: string;
  rel: string;
}

interface FileScan {
  rel: string;
  /** Matching lines (content mode), truncated at `lineCap` when provided. */
  lines: Array<{ line: number; text: string }>;
  matchCount: number;
  /** True when content scanning stopped at the requested line cap. */
  capped: boolean;
}

export const grepTool: Tool = {
  definition: {
    name: "grep",
    description:
      "Search workspace file contents line-by-line with a JavaScript regular expression, or set literal=true for plain text. Use it to locate code or text before reading files. mode=content (default) returns path:line: text matches; mode=files returns matching paths; mode=count returns path:count per file. Skips .git, node_modules, build/dist dirs, binary files and sensitive credential files by default. Use glob to filter files relative to the search path.",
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
        mode: {
          type: "string",
          enum: ["content", "files", "count"],
          description:
            "content (default) returns matching lines; files lists matching paths; count reports matches per file",
        },
        max_results: {
          type: "integer",
          minimum: 1,
          maximum: MAX_RESULTS,
          description: `Maximum reported matches/files (default ${DEFAULT_RESULTS})`,
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  async execute(args, ctx): Promise<ToolResult> {
    if (ctx.signal?.aborted) throw new Error("aborted");
    const pattern = requireString(args, "pattern");
    if (pattern === "") throw new Error("pattern must not be empty");
    const ignoreCase = optionalBoolean(args, "ignore_case") ?? false;
    const literal = optionalBoolean(args, "literal") ?? false;
    const mode = (optionalString(args, "mode") ?? "content") as GrepMode;
    if (!MODES.includes(mode)) {
      throw new Error(`mode must be one of ${MODES.join(", ")}`);
    }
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

    const filesToScan: FileEntry[] = [];
    let skippedSensitive = 0;

    if (stat.isFile()) {
      const rel = relativeToSearchRoot(root, target);
      assertPathAllowed(rel, ctx, "grep");
      const relSearch = path.posix.basename(rel);
      if (!glob || glob.match(relSearch)) filesToScan.push({ full: target, rel });
    } else if (stat.isDirectory()) {
      if (!ctx.allowSensitive) {
        const relTarget = relativeToSearchRoot(root, target);
        if (relTarget && isSensitivePath(relTarget)) assertPathAllowed(relTarget, ctx, "grep");
      }
      await walkFiles(
        root,
        target,
        (file) => {
          if (ctx.signal?.aborted) throw new Error("aborted");
          const relSearch = relativeToSearchRoot(target, file.full);
          if (glob && !glob.match(relSearch)) return;
          if (!ctx.allowSensitive && isSensitivePath(file.rel)) {
            skippedSensitive++;
            return;
          }
          filesToScan.push({ full: file.full, rel: file.rel });
        },
        ctx.signal,
      );
    } else {
      throw new Error(`not a file or directory: ${inputPath}`);
    }

    let scannedFiles = 0;
    const scanFile = async (entry: FileEntry, lineCap?: number): Promise<FileScan | null> => {
      if (ctx.signal?.aborted) throw new Error("aborted");
      let fileStat;
      try {
        fileStat = await fs.stat(entry.full);
      } catch {
        return null;
      }
      if (!fileStat.isFile() || fileStat.size > MAX_FILE_BYTES) return null;
      let text: string;
      try {
        text = await fs.readFile(entry.full, "utf8");
      } catch {
        return null;
      }
      if (text.includes("\u0000")) return null;
      scannedFiles++;
      const lines = text.split(/\r?\n/);
      const found: Array<{ line: number; text: string }> = [];
      let matchCount = 0;
      let capped = false;
      for (let index = 0; index < lines.length; index++) {
        if (ctx.signal?.aborted) throw new Error("aborted");
        const line = lines[index] ?? "";
        if (!regex.test(line)) continue;
        matchCount++;
        if (mode === "content") {
          if (lineCap !== undefined && found.length >= lineCap) {
            capped = true;
            break;
          }
          found.push({
            line: index + 1,
            text: truncate(sanitizeTerminalText(line), MAX_LINE_CHARS),
          });
          if (lineCap !== undefined && found.length > lineCap) {
            // unreachable (guarded above), kept for clarity
            capped = true;
            break;
          }
        } else if (mode === "files") {
          break;
        }
      }
      return { rel: entry.rel, lines: found, matchCount, capped };
    };

    const entries: string[] = [];
    let truncated = false;
    for (
      let batchStart = 0;
      batchStart < filesToScan.length && !truncated;
      batchStart += READ_CONCURRENCY
    ) {
      if (ctx.signal?.aborted) throw new Error("aborted");
      const batch = filesToScan.slice(batchStart, batchStart + READ_CONCURRENCY);
      const remaining = Math.max(0, maxResults - entries.length);
      const lineCap = mode === "content" ? remaining + 1 : undefined;
      const results = await Promise.all(
        batch.map(async (entry) => {
          try {
            return await scanFile(entry, lineCap);
          } catch (error) {
            if (error instanceof Error && error.message === "aborted") throw error;
            return null;
          }
        }),
      );
      for (const result of results) {
        if (!result || result.matchCount === 0) continue;
        if (mode === "content") {
          for (const match of result.lines) {
            if (entries.length >= maxResults) {
              truncated = true;
              break;
            }
            entries.push(`${result.rel}:${match.line}: ${match.text}`);
          }
          if (result.capped || (entries.length >= maxResults && result.lines.length > 0)) {
            // If the file had more lines than fit, or we hit the cap, only mark
            // truncated when there is at least one match left over.
            if (result.capped) truncated = true;
          }
        } else if (mode === "files") {
          if (entries.length >= maxResults) {
            truncated = true;
            break;
          }
          entries.push(result.rel);
        } else {
          if (entries.length >= maxResults) {
            truncated = true;
            break;
          }
          entries.push(`${result.rel}: ${result.matchCount}`);
        }
        if (truncated) break;
      }
    }

    // Detect overflow when content mode reached exactly the cap but the last
    // scanned file itself had more matches than returned.
    if (!truncated && mode === "content" && entries.length >= maxResults) {
      // lineCap was remaining+1 so capped is set when at least one extra match
      // existed in the same file; no further check needed here.
    }

    const notes: string[] = [];
    if (truncated) {
      notes.push(
        mode === "content"
          ? `... stopped after ${entries.length} matches`
          : `... stopped after ${entries.length} files`,
      );
    }
    if (skippedSensitive > 0) {
      notes.push(
        `... skipped ${skippedSensitive} sensitive credential ${skippedSensitive === 1 ? "path" : "paths"} (pass --allow-sensitive to include them)`,
      );
    }
    const emptyMessage = mode === "content" ? "No matches found." : "No matching files found.";
    const content = formatSearchOutput(entries, emptyMessage, notes);
    return {
      content,
      meta: {
        mode,
        matches: entries.length,
        files: entries.length,
        scanned: scannedFiles,
        truncated,
        skippedSensitive,
        ignoreCase,
        literal,
      },
    };
  },
};
