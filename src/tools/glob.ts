import fs from "node:fs/promises";
import path from "node:path";
import { resolveWorkspacePath } from "../util/paths.ts";
import { assertPathAllowed, isSensitivePath } from "../util/sensitive.ts";
import { formatSearchOutput, relativeToSearchRoot, walkFiles } from "./search.ts";
import { optionalInteger, requireString, type Tool, type ToolResult } from "./types.ts";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

export const globTool: Tool = {
  definition: {
    name: "glob",
    description:
      "Find workspace files matching a glob pattern (e.g. **/*.ts or src/**/*.test.ts). Use it to discover paths before reading. Pattern is matched relative to the optional path directory; results are returned relative to the workspace root, sorted and capped. Skips .git, node_modules, build/dist dirs, symlinks and sensitive credential files by default. Matches file names without reading file contents.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, for example **/*.ts" },
        path: {
          type: "string",
          description: "Directory to search, relative to the workspace root (default: workspace)",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIMIT,
          description: `Maximum paths to return (default ${DEFAULT_LIMIT})`,
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  async execute(args, ctx): Promise<ToolResult> {
    const pattern = requireString(args, "pattern");
    if (pattern.trim() === "") throw new Error("pattern must not be empty");
    if (args.path !== undefined && typeof args.path !== "string") throw new Error("path must be a string");
    let matcher: Bun.Glob;
    try {
      matcher = new Bun.Glob(pattern);
    } catch (error) {
      throw new Error(`invalid glob: ${error instanceof Error ? error.message : String(error)}`);
    }
    const limit = optionalInteger(args, "limit", 1, MAX_LIMIT) ?? DEFAULT_LIMIT;
    const root = await fs.realpath(path.resolve(ctx.cwd));
    const inputPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
    const target = await resolveWorkspacePath(ctx.cwd, inputPath);
    const stat = await fs.stat(target);
    if (!stat.isDirectory()) throw new Error(`not a directory: ${inputPath}`);
    if (!ctx.allowSensitive) {
      const relTarget = relativeToSearchRoot(root, target);
      if (relTarget && isSensitivePath(relTarget)) assertPathAllowed(relTarget, ctx, "glob");
    }

    const matches: string[] = [];
    let totalMatches = 0;
    let skippedSensitive = 0;
    let truncated = false;
    const addMatch = (rel: string) => {
      totalMatches++;
      let low = 0;
      let high = matches.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if ((matches[mid] ?? "") < rel) low = mid + 1;
        else high = mid;
      }
      if (low >= limit) {
        truncated = true;
        return;
      }
      matches.splice(low, 0, rel);
      if (matches.length > limit) {
        matches.pop();
        truncated = true;
      }
    };

    await walkFiles(
      root,
      target,
      (file) => {
        if (ctx.signal?.aborted) throw new Error("aborted");
        const relSearch = relativeToSearchRoot(target, file.full);
        if (!matcher.match(relSearch)) return;
        if (!ctx.allowSensitive && isSensitivePath(file.rel)) {
          skippedSensitive++;
          return;
        }
        addMatch(file.rel);
      },
      ctx.signal,
    );

    const notes: string[] = [];
    if (truncated) notes.push(`... truncated to ${limit} of ${totalMatches} matches`);
    if (skippedSensitive > 0) {
      notes.push(
        `... skipped ${skippedSensitive} sensitive credential ${skippedSensitive === 1 ? "path" : "paths"} (pass --allow-sensitive to include them)`,
      );
    }
    const content = formatSearchOutput(matches, "No files found.", notes);
    return {
      content,
      meta: { count: totalMatches, shown: Math.min(totalMatches, limit), truncated, skippedSensitive },
    };
  },
};
