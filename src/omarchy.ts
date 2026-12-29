import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface OmarchyIntegration {
  detected: boolean;
  instructions?: string;
  instructionsPath?: string;
  skills: string[];
}

const MAX_INSTRUCTIONS_CHARS = 12_000;
const MAX_INSTRUCTIONS_BYTES = MAX_INSTRUCTIONS_CHARS * 4 + 4;
const MAX_SKILLS = 50;
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Detects an Omarchy Linux session. Omarchy exports OMARCHY_PATH in login and
 * graphical sessions; the install paths are a fallback for stripped envs.
 */
export function isOmarchyEnvironment(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
  pathExists: (target: string) => boolean = existsSync,
): boolean {
  if (typeof env.OMARCHY_PATH === "string" && env.OMARCHY_PATH.trim().length > 0) {
    return true;
  }
  if (platform !== "linux") return false;
  return pathExists("/usr/share/omarchy") || pathExists("/usr/bin/omarchy");
}

async function readGlobalInstructions(file: string): Promise<string | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, "r");
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return undefined;
    const toRead = Math.min(stat.size, MAX_INSTRUCTIONS_BYTES);
    const buffer = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buffer, 0, toRead, 0);
    if (bytesRead === 0) return undefined;
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    if (stat.size > MAX_INSTRUCTIONS_BYTES) text = text.replace(/\uFFFD+$/, "");
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    const chars = Array.from(trimmed);
    if (chars.length <= MAX_INSTRUCTIONS_CHARS && stat.size <= MAX_INSTRUCTIONS_BYTES) {
      return trimmed;
    }
    return `${chars.slice(0, MAX_INSTRUCTIONS_CHARS).join("")}\n... (global instructions truncated)`;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function discoverSkills(home: string): Promise<string[]> {
  try {
    const dir = path.join(home, ".agents", "skills");
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (!SKILL_NAME.test(entry.name)) continue;
      try {
        const stat = await fs.stat(path.join(dir, entry.name, "SKILL.md"));
        if (stat.isFile()) names.push(entry.name);
      } catch {
        // skip non-skill directories
      }
    }
    return names.sort((a, b) => a.localeCompare(b)).slice(0, MAX_SKILLS);
  } catch {
    return [];
  }
}

/**
 * Loads Omarchy's shared agent instructions (~/.agents/AGENTS.md) and skill
 * names (~/.agents/skills/<name>/SKILL.md) when running on Omarchy. Read-only local
 * files; no network requests and no files written.
 */
export async function loadOmarchyIntegration(
  opts: {
    env?: Record<string, string | undefined>;
    platform?: string;
    home?: string;
    pathExists?: (target: string) => boolean;
  } = {},
): Promise<OmarchyIntegration> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (!isOmarchyEnvironment(env, platform, opts.pathExists)) {
    return { detected: false, skills: [] };
  }
  const home = opts.home ?? env.HOME ?? os.homedir();
  const instructionsPath = path.join(home, ".agents", "AGENTS.md");
  const instructions = await readGlobalInstructions(instructionsPath);
  const skills = await discoverSkills(home);
  return {
    detected: true,
    ...(instructions ? { instructions, instructionsPath } : {}),
    skills,
  };
}
