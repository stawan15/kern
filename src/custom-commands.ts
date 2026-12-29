import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { TUI_COMMANDS, type TuiCommand } from "./terminal/commands.ts";
import { sanitizeTerminalText } from "./util/format.ts";
import { resolveWorkspacePath } from "./util/paths.ts";
import { isSensitivePath } from "./util/sensitive.ts";

export interface CustomCommand {
  /** Command name without the leading slash. */
  name: string;
  description: string;
  template: string;
  source: "project" | "user";
}

const MAX_COMMAND_BYTES = 64 * 1024;
const MAX_COMMANDS = 100;
const MAX_NAME_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 100;
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function reservedCommandNames(): Set<string> {
  const names = new Set<string>(["quit"]);
  for (const command of TUI_COMMANDS) names.add(command.name.slice(1).toLowerCase());
  return names;
}

/** Parses optional `---` frontmatter for `description:` and returns the prompt body. */
export function parseCommandDocument(text: string): { description?: string; template: string } {
  let body = text.replace(/\r\n?/g, "\n");
  let description: string | undefined;
  if (body.startsWith("---\n")) {
    const end = body.indexOf("\n---", 4);
    if (end >= 0) {
      const after = end + 4;
      const boundary = body[after];
      if (boundary === undefined || boundary === "\n") {
        const frontmatter = body.slice(4, end);
        for (const line of frontmatter.split("\n")) {
          const match = /^description:\s*(.*)$/.exec(line.trim());
          if (!match) continue;
          const raw = (match[1] ?? "").trim();
          const unquoted =
            (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
              ? raw.slice(1, -1)
              : raw;
          if (unquoted) description = unquoted;
        }
        body = body.slice(boundary === "\n" ? after + 1 : after);
      }
    }
  }
  const template = body.trim();
  if (!description) {
    const first = template
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (first) description = first.replace(/^#+\s*/, "");
  }
  const clean = sanitizeTerminalText(description ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return {
    ...(clean ? { description: clean.slice(0, MAX_DESCRIPTION_CHARS) } : {}),
    template,
  };
}

/** Expands `$ARGUMENTS` in a command template, appending args when no placeholder exists. */
export function expandCustomCommand(command: Pick<CustomCommand, "template">, args: string): string {
  const trimmed = args.trim();
  if (command.template.includes("$ARGUMENTS")) {
    return command.template.split("$ARGUMENTS").join(trimmed).trim();
  }
  return trimmed ? `${command.template}\n\n${trimmed}`.trim() : command.template;
}

export function parseCommandInvocation(input: string): { name: string; args: string } | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return null;
  const space = trimmed.search(/\s/);
  const token = (space < 0 ? trimmed : trimmed.slice(0, space)).slice(1);
  if (!token) return null;
  const args = space < 0 ? "" : trimmed.slice(space + 1).trim();
  return { name: token, args };
}

/** Resolves a slash-command input against loaded custom commands, returning the expanded prompt. */
export function resolveCustomCommand(
  input: string,
  commands: readonly CustomCommand[],
): { command: CustomCommand; prompt: string } | undefined {
  const invocation = parseCommandInvocation(input);
  if (!invocation) return undefined;
  const command = commands.find((entry) => entry.name === invocation.name);
  if (!command) return undefined;
  return { command, prompt: expandCustomCommand(command, invocation.args) };
}

/** Converts loaded custom commands into palette/help rows. */
export function customCommandRows(commands: readonly CustomCommand[]): TuiCommand[] {
  return commands.map((command) => ({
    name: `/${command.name}`,
    description: command.description,
  }));
}

async function readBoundedFile(file: string): Promise<string | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    const pre = await fs.lstat(file);
    if (!pre.isFile() || pre.isSymbolicLink() || pre.size === 0 || pre.size > MAX_COMMAND_BYTES) {
      return undefined;
    }
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await fs.open(file, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_COMMAND_BYTES) return undefined;
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(8192);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_COMMAND_BYTES) return undefined;
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    if (total === 0) return undefined;
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

interface RawCommand {
  name: string;
  text: string;
}

async function readCommandDirectory(
  dir: string,
  options: { workspace?: string } = {},
): Promise<RawCommand[]> {
  let names: import("node:fs").Dirent[];
  try {
    names = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: RawCommand[] = [];
  const reserved = reservedCommandNames();
  names.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of names) {
    if (found.length >= MAX_COMMANDS) break;
    if (!entry.name.endsWith(".md") || entry.isDirectory() || entry.isSymbolicLink()) continue;
    const name = entry.name.slice(0, -".md".length);
    if (!name || name.length > MAX_NAME_CHARS || !COMMAND_NAME.test(name)) continue;
    if (reserved.has(name.toLowerCase())) continue;
    let filePath = path.join(dir, entry.name);
    if (options.workspace) {
      filePath = await resolveWorkspacePath(options.workspace, `.kern/commands/${entry.name}`).catch(
        () => "",
      );
      if (!filePath) continue;
      const relative = path.relative(options.workspace, filePath).split(path.sep).join("/");
      if (!relative || relative.startsWith("..") || isSensitivePath(relative)) continue;
    }
    const text = await readBoundedFile(filePath);
    if (text !== undefined) found.push({ name, text });
  }
  return found;
}

function toCommands(raw: RawCommand[], source: CustomCommand["source"]): CustomCommand[] {
  const commands: CustomCommand[] = [];
  for (const entry of raw) {
    const parsed = parseCommandDocument(entry.text);
    if (!parsed.template) continue;
    commands.push({
      name: entry.name,
      description: parsed.description ?? `custom command /${entry.name}`,
      template: parsed.template,
      source,
    });
  }
  return commands;
}

/**
 * Loads custom slash commands from `<cwd>/.kern/commands/*.md` and the user
 * config `commands/` directory. Project commands override user commands with
 * the same name; built-in command names are ignored.
 */
export async function loadCustomCommands(
  cwd: string,
  configDir?: string,
): Promise<CustomCommand[]> {
  const workspace = await fs.realpath(path.resolve(cwd)).catch(() => path.resolve(cwd));
  let projectDir = "";
  try {
    projectDir = await resolveWorkspacePath(workspace, ".kern/commands");
  } catch {
    projectDir = "";
  }
  const projectCommands = projectDir
    ? toCommands(await readCommandDirectory(projectDir, { workspace }), "project")
    : [];
  const userCommands = configDir
    ? toCommands(await readCommandDirectory(path.join(configDir, "commands")), "user")
    : [];
  const merged = new Map<string, CustomCommand>();
  for (const command of projectCommands) {
    if (merged.size >= MAX_COMMANDS) break;
    merged.set(command.name, command);
  }
  for (const command of userCommands) {
    if (merged.size >= MAX_COMMANDS) break;
    if (!merged.has(command.name)) merged.set(command.name, command);
  }
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}
