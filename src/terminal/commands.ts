export interface TuiCommand {
  name: string;
  description: string;
}

export const TUI_COMMANDS: readonly TuiCommand[] = [
  { name: "/help", description: "show commands" },
  { name: "/clear", description: "clear conversation and start a new session" },
  { name: "/provider", description: "open provider menu or switch provider/model" },
  { name: "/model", description: "pick or set model id" },
  { name: "/mode", description: "show or set mode: auto, plan or ask" },
  { name: "/effort", description: "show or set effort: low, medium, high or off" },
  { name: "/fallback", description: "show or set fallback provider/model" },
  { name: "/status", description: "show mode, session, checkpoints and usage" },
  { name: "/usage", description: "show OpenCode Go quota windows" },
  { name: "/update", description: "update kern or toggle auto-update" },
  { name: "/compact", description: "summarize older messages to free context" },
  { name: "/brain", description: "search Second Brain or show status" },
  { name: "/diff", description: "show files changed in this session" },
  { name: "/undo", description: "restore files from session checkpoints" },
  { name: "/redo", description: "reapply undone write/edit checkpoints" },
  { name: "/sessions", description: "resume, rename or delete saved sessions" },
  { name: "/copy", description: "copy the last answer (OSC 52)" },
  { name: "/export", description: "export the transcript as markdown" },
  { name: "/allow-sensitive", description: "allow credential-like paths this session" },
  { name: "/sandbox", description: "toggle bash filesystem sandbox" },
  { name: "/exit", description: "quit (also /quit)" },
];

/** Returns built-in commands plus any custom command rows without duplicates. */
export function commandCatalog(extra: readonly TuiCommand[] = []): readonly TuiCommand[] {
  if (extra.length === 0) return TUI_COMMANDS;
  const seen = new Set(TUI_COMMANDS.map((command) => command.name));
  const added: TuiCommand[] = [];
  for (const command of extra) {
    if (seen.has(command.name)) continue;
    seen.add(command.name);
    added.push(command);
  }
  return added.length === 0 ? TUI_COMMANDS : [...TUI_COMMANDS, ...added];
}

export function commandCompletions(input: string, extra: readonly TuiCommand[] = []): string[] {
  if (!input.startsWith("/")) return [];
  if (/\s/.test(input)) return [];
  const prefix = input.trim();
  if (!prefix) return [];
  return commandCatalog(extra)
    .map((command) => command.name)
    .filter((name) => name.startsWith(prefix));
}

/** Completes a slash command on Tab; returns null when nothing changes. */
export function completeCommand(input: string, extra: readonly TuiCommand[] = []): string | null {
  const matches = commandCompletions(input, extra);
  if (matches.length === 0) return null;
  const trimmedInput = input.trim();
  if (matches.includes(trimmedInput)) return `${trimmedInput} `;
  if (matches.length === 1) return `${matches[0]} `;
  let prefix = matches[0] ?? "";
  for (const match of matches.slice(1)) {
    while (prefix.length > 0 && !match.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  const trimmed = input.trim();
  if (prefix.length > trimmed.length) return prefix;
  return `${matches[0]} `;
}
