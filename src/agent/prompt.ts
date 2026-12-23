import fs from "node:fs/promises";
import path from "node:path";
import type { Mode } from "../types.ts";

const MAX_PROJECT_INSTRUCTIONS = 12_000;

export async function loadProjectInstructions(cwd: string): Promise<string> {
  try {
    const text = await fs.readFile(path.join(cwd, "AGENTS.md"), "utf8");
    const trimmed = text.trim();
    if (trimmed.length <= MAX_PROJECT_INSTRUCTIONS) return trimmed;
    return trimmed.slice(0, MAX_PROJECT_INSTRUCTIONS) + "\n... (project instructions truncated)";
  } catch {
    return "";
  }
}

export function buildSystemPrompt(opts: { cwd: string; mode: Mode; projectInstructions?: string }): string {
  const modeText =
    opts.mode === "plan"
      ? "plan: read-only. Only read is available. Explain a concrete plan; do not claim to edit files or run commands."
      : "auto: read, write, edit and bash are available and run without permission prompts.";
  const lines = [
    "You are Kern, a small coding agent running in a terminal.",
    "",
    `Workspace: ${opts.cwd}`,
    `Mode: ${modeText}`,
    "",
    "Use the provided tools to inspect the project before changing it. Read relevant files first, make the smallest correct change, and run relevant tests with bash when useful.",
    "Prefer edit for existing files and write for new files. If a tool fails, read the error and adjust. Never claim a result you did not observe.",
    "Keep answers concise and concrete. Use plain text with simple markdown when helpful.",
  ];
  if (opts.projectInstructions && opts.projectInstructions.trim()) {
    lines.push("", "Project instructions (AGENTS.md):", opts.projectInstructions.trim());
  }
  return lines.join("\n");
}
