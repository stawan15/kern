import path from "node:path";
import { VERSION } from "../src/version.ts";

export function normalizeVersion(input: string): string {
  return input.trim().replace(/^v/, "");
}

/** Extracts a version's Markdown body from CHANGELOG.md. */
export function extractReleaseNotes(changelog: string, version: string): string {
  const wanted = normalizeVersion(version);
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(`## [${wanted}]`));
  if (start < 0) throw new Error(`release notes not found for version ${wanted} in CHANGELOG.md`);
  const out: string[] = [];
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (line.startsWith("## [")) break;
    if (/^\[[^\]]+\]:\s+/.test(line)) break;
    out.push(line);
  }
  const body = out.join("\n").trim();
  if (!body) throw new Error(`release notes section is empty for version ${wanted}`);
  return `${body}\n`;
}

if (import.meta.main) {
  const requested = process.argv[2] ?? VERSION;
  const changelogPath = path.resolve(import.meta.dir, "..", "CHANGELOG.md");
  const changelog = await Bun.file(changelogPath).text();
  process.stdout.write(extractReleaseNotes(changelog, requested));
}
