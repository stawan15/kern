import fs from "node:fs/promises";
import path from "node:path";
import { clipLines } from "../util/format.ts";
import { resolveWorkspacePath } from "../util/paths.ts";
import { assertPathAllowed, isSensitivePath } from "../util/sensitive.ts";
import { relativeToSearchRoot, walkFiles } from "./search.ts";
import { optionalInteger, requireString, type Tool, type ToolResult } from "./types.ts";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

export const globTool: Tool = {
  definition: {
    name: "glob",
    description:
      "Find workspace files matching a glob pattern (e.g. **/*.ts or src/**/*.test.ts). Pattern is matched relative to the optional path directory; results are returned relative to the workspace root, sorted and capped. Skips .git, node_modules, build/dist dirs, symlinks and sensitive credential files by default.",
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
    let skippedSensitive = 0;
    await walkFiles(root, target, (file) => {
      if (ctx.signal?.aborted) throw new Error("aborted");
      const relSearch = relativeToSearchRoot(target, file.full);
      if (!matcher.match(relSearch)) return;
      if (!ctx.allowSensitive && isSensitivePath(file.rel)) {
        skippedSensitive++;
        return;
      }
      matches.push(file.rel);
    });

    matches.sort();
    const truncated = matches.length > limit;
    const shown = matches.slice(0, limit);
    const notes: string[] = [];
    if (truncated) notes.push(`... truncated to ${limit} of ${matches.length} matches`);
    if (skippedSensitive > 0) {
      notes.push(
        `... skipped ${skippedSensitive} sensitive credential ${skippedSensitive === 1 ? "path" : "paths"} (pass --allow-sensitive to include them)`,
      );
    }
    const raw = [...(shown.length > 0 ? shown : ["No files found."]), ...notes].join("\n");
    const content = clipLines(raw, 400, 32_000);
    return {
      content,
      meta: { count: matches.length, shown: shown.length, truncated, skippedSensitive },
    };
  },
};
