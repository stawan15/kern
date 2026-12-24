import fs from "node:fs/promises";
import path from "node:path";
import { clipLines } from "../util/format.ts";

export const OUTPUT_MAX_LINES = 400;
export const OUTPUT_MAX_BYTES = 32_000;

/** Clips search result lines while reserving room for trailing notes. */
export function formatSearchOutput(lines: string[], emptyMessage: string, notes: string[]): string {
  const suffix = notes.length > 0 ? `\n${notes.join("\n")}` : "";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  // Always reserve one line for clipLines' own truncation note.
  const lineReserve = notes.length + 1;
  // Leave headroom for clipLines' own truncation note so the final content
  // still respects the byte cap.
  const body = clipLines(
    (lines.length > 0 ? lines : [emptyMessage]).join("\n"),
    Math.max(1, OUTPUT_MAX_LINES - lineReserve),
    Math.max(1, OUTPUT_MAX_BYTES - suffixBytes - 128),
  );
  return body + suffix;
}

export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
]);

export function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

export interface WalkFile {
  full: string;
  /** Path relative to the workspace root, using forward slashes. */
  rel: string;
}

/**
 * Walks regular files below `dirAbs` (inside `rootAbs`), skipping symlinks and
 * ignored dependency/build directories. Results are deterministic. Returning
 * `false` from `visit` stops the walk early; aborts throw `aborted`.
 */
export async function walkFiles(
  rootAbs: string,
  dirAbs: string,
  visit: (file: WalkFile) => Promise<boolean | void> | boolean | void,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) throw new Error("aborted");
  let entries;
  try {
    entries = await fs.readdir(dirAbs, { withFileTypes: true });
  } catch (error) {
    if (dirAbs === rootAbs) throw error;
    return true;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (signal?.aborted) throw new Error("aborted");
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const keepWalking = await walkFiles(rootAbs, full, visit, signal);
      if (!keepWalking) return false;
      continue;
    }
    if (!entry.isFile()) continue;
    const rel = toPosixPath(path.relative(rootAbs, full));
    const keepWalking = await visit({ full, rel });
    if (keepWalking === false) return false;
  }
  return true;
}

/** Path relative to a search root directory, using forward slashes. */
export function relativeToSearchRoot(searchRootAbs: string, full: string): string {
  return toPosixPath(path.relative(searchRootAbs, full));
}
