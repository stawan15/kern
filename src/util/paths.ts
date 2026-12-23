import fs from "node:fs/promises";
import path from "node:path";

/** True when `target` is the workspace root or inside it (lexical check). */
export function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Resolves a user/model supplied path against the workspace and verifies that
 * both the path and its nearest existing ancestor resolve inside the real
 * workspace root. Existing symlinks that point outside are rejected.
 */
export async function resolveWorkspacePath(cwd: string, input: string): Promise<string> {
  if (!input || input.trim() === "") throw new Error("path is required");
  const root = await fs.realpath(path.resolve(cwd));
  const resolved = path.resolve(root, input);

  // Walk up to the nearest existing path so non-existent files under new
  // directories can still be checked against symlinked ancestors.
  const tail: string[] = [];
  let existing = resolved;
  for (;;) {
    try {
      await fs.lstat(existing);
      break;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      tail.unshift(path.basename(existing));
      existing = parent;
    }
  }

  const realExisting = await fs.realpath(existing);
  const full = tail.length > 0 ? path.resolve(realExisting, ...tail) : realExisting;
  if (!isWithin(root, full)) {
    throw new Error(`path is outside the workspace: ${input}`);
  }
  return full;
}

export function displayPath(cwd: string, fullPath: string): string {
  const rel = path.relative(cwd, fullPath);
  if (rel === "") return ".";
  return isWithin(cwd, fullPath) ? rel.split(path.sep).join("/") : fullPath;
}
