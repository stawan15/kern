import fs from "node:fs/promises";
import path from "node:path";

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
 * ignored dependency/build directories. Results are deterministic.
 */
export async function walkFiles(
  rootAbs: string,
  dirAbs: string,
  visit: (file: WalkFile) => Promise<void> | void,
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dirAbs, { withFileTypes: true });
  } catch (error) {
    if (dirAbs === rootAbs) throw error;
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await walkFiles(rootAbs, full, visit);
      continue;
    }
    if (!entry.isFile()) continue;
    const rel = toPosixPath(path.relative(rootAbs, full));
    await visit({ full, rel });
  }
}

/** Path relative to a search root directory, using forward slashes. */
export function relativeToSearchRoot(searchRootAbs: string, full: string): string {
  return toPosixPath(path.relative(searchRootAbs, full));
}
