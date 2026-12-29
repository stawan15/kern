import { StringDecoder } from "node:string_decoder";
import type { Agent, AgentChange, AgentEvent } from "../agent/loop.ts";
import { ephemeralProviderSessionId, providerSessionId, type LoadedSession, type SessionStore, type SessionWriter } from "../session.ts";
import {
  errorMessage,
  formatDuration,
  formatRetryNotice,
  formatTokens,
  plural,
  sanitizeTerminalText,
  truncate,
} from "../util/format.ts";
import { exportTranscript } from "../export.ts";
import {
  formatBrainRecentLines,
  formatBrainSearchLines,
} from "../brain.ts";
import { parseEffort } from "../util/effort.ts";
import type { Effort, Message, Mode, RetryInfo, ToolApprovalRequest, Usage } from "../types.ts";
import {
  contextUsageTone,
  formatContextCompact,
  formatContextUsage,
  hasCompactableHistory,
  shouldAutoCompact,
  type ContextUsageTone,
} from "../context.ts";
import { formatUsageCompact, formatUsageDetail, type UsageSnapshot } from "../usage.ts";
import type { ModelFetchRequest } from "../models.ts";
import { createCurrentProviderMenu, createSetupProviderMenu, ProviderMenu } from "./provider-menu.ts";
import { QuestionHost } from "./question-prompt.ts";
import { ApprovalHost } from "./approval-prompt.ts";
import { SessionMenu } from "./session-menu.ts";
import { UsagePoller } from "./usage-poller.ts";
import { displayWidth, graphemes, truncateToWidth, wrapAnsiLine } from "./ansi.ts";
import { updateResultLines } from "../update.ts";
import type { ReplRuntime } from "./repl.ts";
import type { QuestionSpec } from "../tools/question.ts";
import type { Style } from "./style.ts";
import { parseMarkdownTable, renderMarkdownTable } from "./table.ts";
import {
  createLineState,
  formatError,
  formatMarkdownLine,
  formatReceipt,
  formatToolLine,
  isFenceLine,
  renderInline,
} from "./transcript.ts";
import type { Receipt, ToolDisplay } from "./transcript.ts";
import type { ToolDiff } from "../tools/diff.ts";
import { renderSideBySideDiff } from "./diff-view.ts";
import { commandCatalog, completeCommand, TUI_COMMANDS, type TuiCommand } from "./commands.ts";
import { loadCustomCommands, resolveCustomCommand, customCommandRows } from "../custom-commands.ts";
import { formatFallbackReason } from "../fallback.ts";

export interface TuiHeaderInfo {
  version: string;
  model: string;
  mode: string;
  cwd: string;
  effort?: Effort;
  /** Preformatted compact provider usage line, e.g. "Go 5h 98% · 7d 62% · 30d 45%". */
  usage?: string;
  /** Preformatted compact context usage label, e.g. "ctx 12%". */
  context?: string;
  /** Optional warning tone for the context label near the limit. */
  contextTone?: ContextUsageTone;
}

export type TuiNoticeTone = "brand" | "warn" | "err";

export type TuiItem =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "tool"; display: ToolDisplay; diff?: ToolDiff }
  | { kind: "receipt"; receipt: Receipt }
  | { kind: "error"; message: string }
  | { kind: "notice"; title: string; lines: string[]; footer?: string; tone?: TuiNoticeTone };

export interface TuiKey {
  name: string;
  text?: string;
}

export type TuiAction =
  | { action: "submit"; text: string }
  | { action: "interrupt" }
  | { action: "exit" }
  | { action: "toggle-mode" }
  | { action: "complete" }
  | null;

export { TUI_COMMANDS, commandCompletions, completeCommand } from "./commands.ts";
export type { TuiCommand } from "./commands.ts";

export function osc52Copy(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
}

export interface TuiStats {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  startedAt: number;
}

export function formatUsageSummary(stats: TuiStats, now = Date.now()): string {
  const parts = [
    plural(stats.turns, "turn"),
    `${formatTokens(stats.inputTokens)} in / ${formatTokens(stats.outputTokens)} out`,
  ];
  if (stats.cacheReadTokens > 0) parts.push(`${formatTokens(stats.cacheReadTokens)} cached`);
  parts.push(`${formatDuration(Math.max(0, now - stats.startedAt))} elapsed`);
  return parts.join(" · ");
}

function formatSessionStamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const KEY_SEQUENCES: ReadonlyArray<readonly [string, string]> = [
  ["\x1b[200~", "paste-start"],
  ["\x1b[Z", "shift-tab"],
  ["\x1b\r", "newline"],
  ["\x1b[13;2u", "newline"],
  ["\x1b[27;2;13~", "newline"],
  ["\x1b[A", "up"],
  ["\x1b[B", "down"],
  ["\x1b[C", "right"],
  ["\x1b[D", "left"],
  ["\x1bOA", "up"],
  ["\x1bOB", "down"],
  ["\x1bOC", "right"],
  ["\x1bOD", "left"],
  ["\x1b[H", "home"],
  ["\x1b[F", "end"],
  ["\x1bOH", "home"],
  ["\x1bOF", "end"],
  ["\x1b[1~", "home"],
  ["\x1b[4~", "end"],
  ["\x1b[3~", "delete"],
  ["\x1b[5~", "pageup"],
  ["\x1b[6~", "pagedown"],
];

const CONTROL_KEYS: Record<string, string> = {
  "\r": "enter",
  "\n": "newline",
  "\t": "tab",
  "\x7f": "backspace",
  "\b": "backspace",
  "\x03": "ctrl-c",
  "\x04": "ctrl-d",
  "\x01": "home",
  "\x05": "end",
  "\x15": "ctrl-u",
  "\x0b": "ctrl-k",
  "\x17": "ctrl-w",
  "\x0c": "redraw",
};

export class TuiInputParser {
  private buffer = "";
  private pasting = false;

  feed(chunk: string): TuiKey[] {
    this.buffer += chunk;
    return this.drain(false);
  }

  hasPendingEscape(): boolean {
    return !this.pasting && this.buffer.startsWith("\x1b");
  }

  /** Flush a lone or incomplete escape after the caller's short timeout. */
  flush(): TuiKey[] {
    if (!this.buffer || this.pasting) return [];
    return this.drain(true);
  }

  private drain(flush: boolean): TuiKey[] {
    const keys: TuiKey[] = [];
    const data = this.buffer;
    let i = 0;

    while (i < data.length) {
      if (this.pasting) {
        const marker = "\x1b[201~";
        const end = data.indexOf(marker, i);
        if (end < 0) break;
        const content = data.slice(i, end);
        if (content.length > 0) keys.push({ name: "paste", text: content });
        this.pasting = false;
        i = end + marker.length;
        continue;
      }

      if (data.startsWith("\x1b[200~", i)) {
        this.pasting = true;
        i += 6;
        continue;
      }

      const code = data.codePointAt(i);
      if (code === undefined) break;
      const char = String.fromCodePoint(code);

      if (char === "\x1b") {
        const rest = data.slice(i);
        if (rest === "\x1b") {
          if (flush) {
            keys.push({ name: "esc" });
            i += 1;
          }
          break;
        }
        if (rest.startsWith("\x1b[<")) {
          const mouse = rest.match(/^\x1b\[<(\d+);\d+;\d+([Mm])/);
          if (mouse) {
            const button = Number(mouse[1]) & ~28;
            if (mouse[2] === "M") {
              if (button === 64) keys.push({ name: "wheelup" });
              else if (button === 65) keys.push({ name: "wheeldown" });
            }
            i += mouse[0].length;
            continue;
          }
          if (flush) {
            i = data.length;
            continue;
          }
          break;
        }
        let matched = false;
        for (const [sequence, name] of KEY_SEQUENCES) {
          if (name === "paste-start") continue;
          if (rest.startsWith(sequence)) {
            keys.push({ name });
            i += sequence.length;
            matched = true;
            break;
          }
        }
        if (matched) continue;
        if (rest.startsWith("\x1b[") || rest.startsWith("\x1bO")) {
          const complete = rest.match(/^\x1b(?:\[[0-9;?]*[ -/]*[@-~]|O[A-Za-z])/);
          if (complete) {
            i += complete[0].length;
            continue;
          }
          if (flush) {
            keys.push({ name: "esc" });
            i += 1;
            continue;
          }
          break;
        }
        keys.push({ name: "esc" });
        i += 1;
        continue;
      }

      const control = CONTROL_KEYS[char];
      if (control) {
        if (control === "enter" && data[i + 1] === "\n") i += 1;
        keys.push({ name: control });
        i += char.length;
        continue;
      }
      if (code < 0x20 || code === 0x7f) {
        i += char.length;
        continue;
      }

      let text = "";
      while (i < data.length) {
        const next = data.codePointAt(i);
        if (next === undefined) break;
        if (next < 0x20 || next === 0x7f) break;
        const nextChar = String.fromCodePoint(next);
        if (nextChar === "\x1b") break;
        text += nextChar;
        i += nextChar.length;
      }
      if (text) keys.push({ name: "text", text });
    }
    this.buffer = data.slice(i);
    return keys;
  }
}

// Leave headroom for wide/combining grapheme clusters in a single paste.
const MAX_INPUT_GRAPHEMES = 8000;
const MAX_ITEMS = 2000;

export class TuiModel {
  items: TuiItem[] = [];
  inputChars: string[] = [];
  cursor = 0;
  history: string[] = [];
  historyIndex = -1;
  historyDraft = "";
  scrollOffset = 0;
  busy = false;
  spinner = 0;
  hintArmed = false;
  activeTool?: { name: string; target: string };
  /** Number of in-flight tools in the current step (for +N more status). */
  activeToolCount = 0;
  retryInfo?: RetryInfo;
  /** Elapsed wall time for the current busy turn, shown after controls. */
  busyElapsedMs?: number;
  /** True while /update is checking/downloading/installing. */
  updating = false;
  updateProgress?: string;
  updateAbort?: AbortController;
  stats: TuiStats = { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, startedAt: Date.now() };

  inputText(): string {
    return this.inputChars.join("");
  }

  private normalizeInput(text: string): string {
    return sanitizeTerminalText(text.replace(/\r\n?/g, "\n")).replace(/\t/g, "    ");
  }

  private applyFullText(text: string, cursorOffset: number): void {
    const all = graphemes(text);
    const nextChars = all.slice(0, MAX_INPUT_GRAPHEMES);
    let cursor = 0;
    let consumed = 0;
    for (const part of nextChars) {
      if (consumed + part.length > cursorOffset) break;
      consumed += part.length;
      cursor++;
    }
    this.inputChars = nextChars;
    this.cursor = cursor;
  }

  setInput(text: string): void {
    const clean = this.normalizeInput(text);
    this.applyFullText(clean, clean.length);
  }

  insert(text: string): void {
    const clean = this.normalizeInput(text);
    if (!clean) return;
    const before = this.inputChars.slice(0, this.cursor).join("");
    const after = this.inputChars.slice(this.cursor).join("");
    this.applyFullText(before + clean + after, before.length + clean.length);
    this.historyIndex = -1;
    this.historyDraft = "";
  }

  backspace(): void {
    if (this.cursor <= 0) return;
    const before = this.inputChars.slice(0, this.cursor - 1).join("");
    const after = this.inputChars.slice(this.cursor).join("");
    this.applyFullText(before + after, before.length);
  }

  deleteForward(): void {
    if (this.cursor >= this.inputChars.length) return;
    const before = this.inputChars.slice(0, this.cursor).join("");
    const after = this.inputChars.slice(this.cursor + 1).join("");
    this.applyFullText(before + after, before.length);
  }

  moveLeft(): void {
    this.cursor = Math.max(0, this.cursor - 1);
  }

  moveRight(): void {
    this.cursor = Math.min(this.inputChars.length, this.cursor + 1);
  }

  clearBeforeCursor(): void {
    const after = this.inputChars.slice(this.cursor).join("");
    this.applyFullText(after, 0);
  }

  clearAfterCursor(): void {
    const before = this.inputChars.slice(0, this.cursor).join("");
    this.applyFullText(before, before.length);
  }

  deleteWord(): void {
    let start = this.cursor;
    while (start > 0 && this.inputChars[start - 1] === " ") start--;
    while (start > 0 && this.inputChars[start - 1] !== " ") start--;
    const before = this.inputChars.slice(0, start).join("");
    const after = this.inputChars.slice(this.cursor).join("");
    this.applyFullText(before + after, before.length);
  }

  historyPrev(): void {
    if (this.history.length === 0) return;
    if (this.historyIndex === -1) {
      this.historyDraft = this.inputText();
      this.historyIndex = this.history.length - 1;
    } else if (this.historyIndex > 0) {
      this.historyIndex--;
    }
    this.setInput(this.history[this.historyIndex] ?? "");
  }

  historyNext(): void {
    if (this.historyIndex === -1) return;
    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex++;
      this.setInput(this.history[this.historyIndex] ?? "");
      return;
    }
    this.historyIndex = -1;
    this.setInput(this.historyDraft);
    this.historyDraft = "";
  }

  submit(): string | null {
    const text = this.inputText().trim();
    if (!text) {
      this.setInput("");
      this.historyIndex = -1;
      this.hintArmed = false;
      return null;
    }
    if (this.history[this.history.length - 1] !== text) {
      this.history.push(text);
      if (this.history.length > 200) this.history.shift();
    }
    this.setInput("");
    this.historyIndex = -1;
    this.historyDraft = "";
    this.hintArmed = false;
    this.scrollOffset = 0;
    return text;
  }

  pushItem(item: TuiItem): TuiItem {
    this.items.push(item);
    if (this.items.length > MAX_ITEMS) this.items.splice(0, this.items.length - MAX_ITEMS);
    return item;
  }

  addNotice(notice: Omit<Extract<TuiItem, { kind: "notice" }>, "kind">): void {
    this.pushItem({ kind: "notice", ...notice });
    this.scrollOffset = 0;
  }

  addError(message: string): void {
    this.pushItem({ kind: "error", message });
    this.scrollOffset = 0;
  }

  dismissNotice(): boolean {
    for (let i = this.items.length - 1; i >= 0; i--) {
      if (this.items[i]?.kind === "notice") {
        this.items.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  home(): void {
    let index = this.cursor;
    while (index > 0 && this.inputChars[index - 1] !== "\n") index--;
    this.cursor = index;
  }

  end(): void {
    let index = this.cursor;
    while (index < this.inputChars.length && this.inputChars[index] !== "\n") index++;
    this.cursor = index;
  }

  lastAssistantText(): string {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (item?.kind === "assistant" && item.text.trim()) return item.text;
    }
    return "";
  }

  recordTurn(usage: Usage): void {
    this.stats.turns++;
    this.stats.inputTokens += usage.inputTokens ?? 0;
    this.stats.outputTokens += usage.outputTokens ?? 0;
    this.stats.cacheReadTokens += usage.cacheReadTokens ?? 0;
  }

  clearConversation(): void {
    this.items = [];
    this.scrollOffset = 0;
    this.hintArmed = false;
    this.activeTool = undefined;
    this.activeToolCount = 0;
    this.retryInfo = undefined;
    this.stats = { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, startedAt: Date.now() };
  }

  /** Rebuilds the visible transcript from resumed session messages. */
  loadConversation(messages: readonly Message[]): void {
    this.clearConversation();
    for (const message of messages) {
      if (message.role === "user") {
        this.pushItem({ kind: "user", text: message.content });
      } else if (message.role === "assistant") {
        if (message.content.trim()) this.pushItem({ kind: "assistant", text: message.content });
      } else if (message.role === "tool") {
        const first = sanitizeTerminalText(message.content).split(/\r?\n/)[0] ?? "";
        this.pushItem({
          kind: "tool",
          display: {
            name: message.toolName ?? "tool",
            target: truncate(first.trim() || "(no output)", 60),
            ok: !message.isError,
            durationMs: 0,
          },
        });
      }
    }
  }

  handleKey(key: TuiKey, pageSize = 10): TuiAction {
    if (key.name === "ctrl-c") {
      if (this.busy) {
        this.hintArmed = false;
        return { action: "interrupt" };
      }
      if (this.inputChars.length > 0) {
        this.setInput("");
        this.hintArmed = true;
        return null;
      }
      if (this.hintArmed) return { action: "exit" };
      this.hintArmed = true;
      return null;
    }

    if (key.name === "esc") {
      this.hintArmed = false;
      this.dismissNotice();
      return null;
    }

    if (key.name === "pageup") {
      this.hintArmed = false;
      this.scrollOffset += Math.max(1, pageSize);
      return null;
    }
    if (key.name === "pagedown") {
      this.hintArmed = false;
      this.scrollOffset = Math.max(0, this.scrollOffset - Math.max(1, pageSize));
      return null;
    }
    if (key.name === "wheelup") {
      this.hintArmed = false;
      this.scrollOffset += 3;
      return null;
    }
    if (key.name === "wheeldown") {
      this.hintArmed = false;
      this.scrollOffset = Math.max(0, this.scrollOffset - 3);
      return null;
    }

    this.hintArmed = false;
    if (this.busy) return null;

    if (key.name === "shift-tab") return { action: "toggle-mode" };
    if (key.name === "tab") return { action: "complete" };
    if (key.name === "newline") {
      this.insert("\n");
      return null;
    }
    if (key.name === "enter") {
      const current = this.inputText();
      const trailingBackslashes = current.match(/\\+$/)?.[0].length ?? 0;
      if (trailingBackslashes % 2 === 1) {
        const before = this.inputChars.slice(0, -1).join("");
        this.applyFullText(`${before}\n`, before.length + 1);
        return null;
      }
      const text = this.submit();
      return text ? { action: "submit", text } : null;
    }
    if (key.name === "ctrl-d") {
      if (this.inputChars.length === 0) return { action: "exit" };
      this.deleteForward();
      return null;
    }
    if (key.name === "text" || key.name === "paste") {
      if (key.text) this.insert(key.text);
      return null;
    }
    switch (key.name) {
      case "backspace":
        this.backspace();
        break;
      case "delete":
        this.deleteForward();
        break;
      case "left":
        this.moveLeft();
        break;
      case "right":
        this.moveRight();
        break;
      case "home":
        this.home();
        break;
      case "end":
        this.end();
        break;
      case "up":
        this.historyPrev();
        break;
      case "down":
        this.historyNext();
        break;
      case "ctrl-u":
        this.clearBeforeCursor();
        break;
      case "ctrl-k":
        this.clearAfterCursor();
        break;
      case "ctrl-w":
        this.deleteWord();
        break;
      default:
        break;
    }
    return null;
  }
}

export function setTuiMode(
  ctx: {
    agent: Pick<Agent, "getMode" | "setMode">;
    info: TuiHeaderInfo;
    model: TuiModel;
    brainEnabled?: boolean;
  },
  mode: Mode,
): Mode {
  ctx.agent.setMode(mode);
  ctx.info.mode = mode;
  const tools = ctx.brainEnabled ? ", brain_search" : "";
  ctx.model.addNotice({
    title: `Mode: ${mode}`,
    lines: [
      mode === "plan"
        ? `plan is read-only: read, grep, glob${tools} and question are available`
        : mode === "ask"
          ? `ask mode: read, grep, glob${tools} and question run directly; write, edit and bash ask for approval`
          : "auto mode: read, write, edit, bash, grep, glob and question are available",
      "shift+tab cycles auto/plan/ask · /mode <auto|plan|ask> sets it directly",
    ],
    footer: "esc to dismiss",
    tone: mode === "auto" ? "brand" : "warn",
  });
  return mode;
}

export function toggleTuiMode(ctx: {
  agent: Pick<Agent, "getMode" | "setMode">;
  info: TuiHeaderInfo;
  model: TuiModel;
  brainEnabled?: boolean;
}): Mode {
  const current = ctx.agent.getMode();
  return setTuiMode(ctx, current === "auto" ? "plan" : current === "plan" ? "ask" : "auto");
}

/** Validates a /mode argument (empty means show current mode). */
export function parseTuiModeArg(arg: string): Mode | null | undefined {
  const value = arg.trim().toLowerCase();
  if (!value) return undefined;
  if (value === "auto" || value === "plan" || value === "ask") return value;
  return null;
}

export function applyTurnEvent(
  model: TuiModel,
  event: AgentEvent,
  state: { assistant?: Extract<TuiItem, { kind: "assistant" }> },
): "immediate" | "render" {
  model.retryInfo = undefined;
  switch (event.type) {
    case "text": {
      if (!state.assistant) {
        state.assistant = model.pushItem({ kind: "assistant", text: "" }) as Extract<TuiItem, { kind: "assistant" }>;
      }
      state.assistant.text += event.text;
      return "render";
    }
    case "fallback":
      state.assistant = undefined;
      model.addNotice({
        title: "Fallback",
        lines: [
          `primary failed: ${formatFallbackReason(event.reason)}`,
          `trying ${sanitizeTerminalText(event.name)}/${sanitizeTerminalText(event.model)} for the rest of this turn`,
        ],
        footer: "configure fallback with --fallback or /fallback",
        tone: "warn",
      });
      return "immediate";
    case "tool_start":
      state.assistant = undefined;
      model.activeTool = { name: event.name, target: event.target };
      model.activeToolCount += 1;
      return "immediate";
    case "tool":
      state.assistant = undefined;
      model.activeToolCount = Math.max(0, model.activeToolCount - 1);
      if (model.activeToolCount === 0) model.activeTool = undefined;
      model.pushItem({
        kind: "tool",
        display: event.display,
        ...(event.diff ? { diff: event.diff } : {}),
      });
      return "render";
    case "turn_end":
      state.assistant = undefined;
      model.activeTool = undefined;
      model.activeToolCount = 0;
      model.recordTurn(event.usage);
      model.pushItem({
        kind: "receipt",
        receipt: { durationMs: event.durationMs, tools: event.tools, usage: event.usage },
      });
      return "render";
    case "error":
      state.assistant = undefined;
      model.activeTool = undefined;
      model.activeToolCount = 0;
      model.pushItem({ kind: "error", message: event.message });
      return "render";
  }
}

export interface TuiFrameOptions {
  width: number;
  height: number;
  style: Style;
  info: TuiHeaderInfo;
  items: TuiItem[];
  inputText: string;
  inputCursor: number;
  busy: boolean;
  updating?: boolean;
  updateProgress?: string;
  spinner: number;
  scrollOffset: number;
  hintArmed: boolean;
  activeTool?: { name: string; target: string };
  activeToolCount?: number;
  retryInfo?: RetryInfo;
  /** Elapsed wall time for the current busy turn, shown after controls. */
  busyElapsedMs?: number;
  /** True while first-run provider setup is still pending. */
  setupRequired?: boolean;
  /** Custom slash commands shown in the palette and footer completion hints. */
  commands?: readonly TuiCommand[];
  menu?: {
    lines: string[];
    hint: string;
    focus?: number;
    errorLine?: number;
    /** Short label shown in the input box, e.g. "provider menu". */
    label?: string;
  };
  question?: {
    lines: string[];
    hint: string;
    focus?: number;
    /** Free-form answer input when the question prompt is in custom mode. */
    input?: { text: string; cursor: number };
  };
}

export interface TuiFrame {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
  cursorVisible: boolean;
  transcriptHeight: number;
  scrollOffset: number;
}

const MARGIN = 2;
const SPINNER = ["-", "\\", "|", "/"];
const INPUT_PLACEHOLDER = "Type a task, or / for commands...";
const EMPTY_HINT = "Try: explain this repo · fix failing tests · review my changes";
const EMPTY_SETUP_HINT = "No provider connected · run /provider or press enter to connect";

interface StyledPart {
  text: string;
  render: (text: string) => string;
}

function renderStyledParts(parts: readonly StyledPart[], maxWidth: number): string {
  let out = "";
  let remaining = Math.max(0, maxWidth);
  for (const part of parts) {
    if (remaining <= 0) break;
    const fitted = truncateToWidth(part.text, remaining);
    if (!fitted) continue;
    out += part.render(fitted);
    remaining -= displayWidth(fitted);
  }
  return out;
}

function renderNotice(notice: Extract<TuiItem, { kind: "notice" }>, cols: number, style: Style): string[] {
  const tone = notice.tone ?? "brand";
  const margin = " ".repeat(MARGIN);
  const contentWidth = Math.max(1, cols - MARGIN * 2);
  const out: string[] = [];
  const pushWrapped = (content: string, styled?: string) => {
    if (content === "") {
      out.push("");
      return;
    }
    for (const line of wrapAnsiLine(styled ?? content, contentWidth)) {
      out.push(`${margin}${line}`);
    }
  };
  const title = sanitizeTerminalText(notice.title);
  const titleStyled = style.bold(tone === "warn" ? style.warn(title) : tone === "err" ? style.err(title) : style.brand(title));
  pushWrapped(title, titleStyled);
  for (const line of notice.lines) pushWrapped(sanitizeTerminalText(line));
  if (notice.footer) {
    pushWrapped(sanitizeTerminalText(notice.footer), style.muted(sanitizeTerminalText(notice.footer)));
  }
  return out;
}

function renderItemUncached(item: TuiItem, cols: number, style: Style, initialInCode = false): string[] {
  const margin = " ".repeat(MARGIN);
  const contentWidth = Math.max(1, cols - MARGIN * 2);
  const lines: string[] = [];
  const push = (text: string) => {
    for (const line of wrapAnsiLine(text, contentWidth)) lines.push(margin + line);
  };

  switch (item.kind) {
    case "user": {
      const rawLines = sanitizeTerminalText(item.text).split("\n");
      rawLines.forEach((line, index) => {
        const prefix = index === 0 ? `${style.bold(style.accent(">"))} ` : "  ";
        push(prefix + line);
      });
      break;
    }
    case "assistant": {
      const state = createLineState();
      state.inCode = initialInCode;
      const rawLines = item.text.split("\n");
      if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") rawLines.pop();
      const cleaned = rawLines.map((raw) => sanitizeTerminalText(raw).replace(/\t/g, "    "));
      for (let index = 0; index < cleaned.length; index++) {
        const cleanRaw = cleaned[index] ?? "";
        if (!state.inCode && !isFenceLine(cleanRaw)) {
          const parsed = parseMarkdownTable(cleaned, index);
          if (parsed) {
            state.lastBlank = false;
            for (const line of renderMarkdownTable(parsed.table, style, contentWidth)) {
              lines.push(margin + line);
            }
            index = parsed.next - 1;
            continue;
          }
        }
        const list =
          state.inCode || isFenceLine(cleanRaw)
            ? null
            : cleanRaw.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
        if (list) {
          state.lastBlank = false;
          const rawIndent = list[1] ?? "";
          const marker = list[2] ?? "-";
          const markerWidth = displayWidth(marker) + 1;
          if (markerWidth < contentWidth) {
            const availableTarget = Math.min(12, Math.max(1, contentWidth - markerWidth));
            const maxIndent = Math.max(0, contentWidth - markerWidth - availableTarget);
            const indent =
              displayWidth(rawIndent) <= maxIndent ? rawIndent : " ".repeat(maxIndent);
            const prefixStyled = `${indent}${style.dim(marker)} `;
            const prefixWidth = displayWidth(indent) + markerWidth;
            const available = Math.max(1, contentWidth - prefixWidth);
            const wrapped = wrapAnsiLine(renderInline(list[3] ?? "", style), available);
            wrapped.forEach((line, index) => {
              lines.push(margin + (index === 0 ? prefixStyled : " ".repeat(prefixWidth)) + line);
            });
            continue;
          }
        }
        const rendered = formatMarkdownLine(cleanRaw, style, state);
        if (rendered === null) continue;
        if (rendered === "") {
          lines.push("");
          continue;
        }
        push(rendered);
      }
      break;
    }
    case "tool": {
      push(formatToolLine(item.display, style));
      if (item.diff && item.diff.rows.length > 0 && item.display.ok) {
        const diffWidth = Math.max(1, contentWidth - 2);
        for (const line of renderSideBySideDiff(item.diff, diffWidth, style)) {
          lines.push(`${margin}  ${line}`);
        }
      }
      break;
    }
    case "receipt":
      push(formatReceipt(item.receipt, style));
      break;
    case "error":
      push(formatError(item.message, style));
      break;
    case "notice":
      return renderNotice(item, cols, style);
  }
  return lines;
}

export interface TuiRenderCache {
  itemLines: WeakMap<TuiItem, { key: string; lines: string[] }>;
}

export function createTuiRenderCache(): TuiRenderCache {
  return { itemLines: new WeakMap() };
}

function styleKey(style: Style): string {
  return style.enabled ? (style.truecolor ? "tc" : "16") : "plain";
}

function renderItem(
  item: TuiItem,
  cols: number,
  style: Style,
  cache?: TuiRenderCache,
  initialInCode = false,
): string[] {
  if (!cache) return renderItemUncached(item, cols, style, initialInCode);
  const assistantKey = item.kind === "assistant" ? `|${item.text.length}|${initialInCode ? 1 : 0}` : "";
  const key = `${cols}|${styleKey(style)}|${item.kind}${assistantKey}`;
  const hit = cache.itemLines.get(item);
  if (hit && hit.key === key) return hit.lines;
  const lines = renderItemUncached(item, cols, style, initialInCode);
  cache.itemLines.set(item, { key, lines });
  return lines;
}

function buildTranscriptLines(opts: TuiFrameOptions, cols: number, cache?: TuiRenderCache): string[] {
  const lines: string[] = [];
  let prevKind: string | undefined;
  const addGap = (kind: string) => {
    if (lines.length === 0) return;
    const grouped = (kind === "tool" || kind === "receipt") && (prevKind === "tool" || prevKind === "receipt");
    if (!grouped && lines[lines.length - 1] !== "") lines.push("");
  };

  if (opts.items.length === 0) {
    const width = Math.max(1, cols - MARGIN * 2);
    const hint = opts.setupRequired ? EMPTY_SETUP_HINT : EMPTY_HINT;
    for (const line of wrapAnsiLine(opts.style.muted(hint), width)) {
      lines.push(`${" ".repeat(MARGIN)}${line}`);
    }
    return lines;
  }

  let openFence = false;
  for (const item of opts.items) {
    addGap(item.kind);
    if (item.kind === "user") openFence = false;
    const rendered = renderItem(item, cols, opts.style, cache, openFence);
    if (rendered.length > 0) {
      lines.push(...rendered);
      prevKind = item.kind;
    }
    if (item.kind === "assistant") {
      for (const raw of item.text.split("\n")) {
        const line = sanitizeTerminalText(raw).replace(/\t/g, "    ");
        if (isFenceLine(line)) openFence = !openFence;
      }
    }
  }
  return lines;
}

const MAX_INPUT_ROWS = 4;

/** Visible transcript rows available to the question panel for a terminal height. */
export function questionViewportHeight(totalRows: number, hasUsage = false): number {
  const rows = Math.max(5, Math.min(Math.floor(totalRows), 5000));
  const ruleTopRow = rows - 4; // question input is always one row, plus rules/footer
  const headerRows = Math.min(hasUsage ? 4 : 3, Math.max(0, ruleTopRow - 1));
  return Math.max(0, ruleTopRow - headerRows);
}

/** Chooses a menu viewport window, keeping focus and any error row visible when possible. */
function menuWindowStart(
  total: number,
  height: number,
  focus: number,
  errorLine?: number,
): number {
  const maxStart = Math.max(0, total - height);
  const clampStart = (value: number) => Math.max(0, Math.min(value, maxStart));
  if (errorLine === undefined) return clampStart(focus - Math.floor(height / 2));
  if (height <= 1) return clampStart(errorLine);
  const low = Math.max(0, Math.max(focus, errorLine) - height + 1);
  const high = Math.min(Math.min(focus, errorLine), maxStart);
  if (low <= high) {
    return clampStart(Math.max(low, Math.min(high, focus - Math.floor(height / 2))));
  }
  return clampStart(errorLine - Math.floor(height / 2));
}

function splitInputLines(chars: string[]): string[][] {
  const lines: string[][] = [[]];
  for (const char of chars) {
    if (char === "\n") lines.push([]);
    else lines[lines.length - 1]?.push(char);
  }
  return lines;
}

function fitInputWindow(
  chars: string[],
  cursor: number,
  width: number,
): { text: string; cursorWidth: number } {
  const maxWidth = Math.max(1, width);
  const widths = chars.map((char) => displayWidth(char));
  let start = cursor;
  let cursorWidth = 0;
  while (start > 0) {
    const w = widths[start - 1] ?? 0;
    if (cursorWidth + w > maxWidth) break;
    start--;
    cursorWidth += w;
  }
  let end = start;
  let used = 0;
  while (end < chars.length) {
    const w = widths[end] ?? 0;
    if (used + w > maxWidth) break;
    used += w;
    end++;
  }
  return {
    text: chars.slice(start, end).join(""),
    cursorWidth,
  };
}

export function renderTuiFrame(opts: TuiFrameOptions, cache?: TuiRenderCache): TuiFrame {
  const cols = Math.max(10, Math.min(Math.floor(opts.width), 10000));
  const rows = Math.max(5, Math.min(Math.floor(opts.height), 5000));
  const style = opts.style;
  const margin = " ".repeat(MARGIN);
  const lines = new Array<string>(rows).fill("");

  const questionActive = opts.question !== undefined;
  const questionInput = opts.question?.input;
  const inputChars = questionInput
    ? graphemes(questionInput.text)
    : questionActive
      ? []
      : opts.busy || opts.menu || !opts.inputText
        ? []
        : graphemes(opts.inputText);
  const inputLines = splitInputLines(
    questionInput ? inputChars : opts.inputText ? graphemes(opts.inputText) : [],
  );
  const desiredInputRows = questionInput
    ? 1
    : questionActive || opts.busy || opts.menu || !opts.inputText
      ? 1
      : inputLines.length;
  const maxInputRows = Math.max(1, Math.min(MAX_INPUT_ROWS, rows - 4));
  const inputRows = Math.max(1, Math.min(desiredInputRows, maxInputRows));
  const bottomRows = inputRows + 3;
  const ruleTopRow = rows - bottomRows;

  // Header: minimal brand line, quiet metadata and optional usage line.
  const cleaner = (value: string) => sanitizeTerminalText(value).replace(/\s+/g, " ").trim();
  const textWidth = Math.max(1, cols - MARGIN * 2);
  const brandBudget = Math.max(1, cols - MARGIN);
  const brandStyled = renderStyledParts(
    [
      { text: ">_ ", render: (value) => style.bold(style.accent(value)) },
      { text: "kern ", render: (value) => style.bold(style.brand(value)) },
      { text: cleaner(opts.info.version), render: (value) => style.muted(value) },
    ],
    brandBudget,
  );
  const brandLine = `${margin}${brandStyled}`;
  const modelLabel =
    cleaner(opts.info.model) + (opts.info.effort ? ` · effort ${cleaner(opts.info.effort)}` : "");
  const metaStyled = renderStyledParts(
    [
      { text: modelLabel, render: (value) => value },
      { text: " · ", render: (value) => style.muted(value) },
      { text: cleaner(opts.info.mode), render: (value) => style.brand(value) },
      { text: " · ", render: (value) => style.muted(value) },
      { text: cleaner(opts.info.cwd), render: (value) => style.muted(value) },
    ],
    textWidth,
  );
  const header: string[] = [brandLine, `${margin}${metaStyled}`];
  if (opts.info.usage) {
    header.push(`${margin}${style.muted(truncateToWidth(cleaner(opts.info.usage), textWidth))}`);
  }
  header.push("");
  const headerRows = Math.min(header.length, Math.max(0, ruleTopRow - 1));
  const transcriptHeight = Math.max(0, ruleTopRow - headerRows);
  for (let i = 0; i < headerRows; i++) lines[i] = header[i] ?? "";

  // Transcript viewport (or question/menu panel when open).
  const paletteInput = opts.inputText;
  const commandPaletteMatches =
    !questionActive &&
    !opts.menu &&
    !opts.busy &&
    paletteInput.startsWith("/") &&
    !/\s/.test(paletteInput)
      ? commandCatalog(opts.commands).filter((command) => command.name.startsWith(paletteInput))
      : [];
  let offset = 0;
  let slice: string[];
  if (opts.question) {
    const questionLines = opts.question.lines;
    const focus = Math.min(
      Math.max(0, opts.question.focus ?? 0),
      Math.max(0, questionLines.length - 1),
    );
    let start = 0;
    if (transcriptHeight > 0 && questionLines.length > transcriptHeight) {
      start = menuWindowStart(questionLines.length, transcriptHeight, focus);
    }
    slice = questionLines.slice(start, start + transcriptHeight);
  } else if (opts.menu) {
    const menuLines = opts.menu.lines;
    const focus = Math.min(
      Math.max(0, opts.menu.focus ?? 0),
      Math.max(0, menuLines.length - 1),
    );
    let start = 0;
    if (transcriptHeight > 0 && menuLines.length > transcriptHeight) {
      const errorLine =
        opts.menu.errorLine !== undefined
          ? Math.min(Math.max(0, opts.menu.errorLine), menuLines.length - 1)
          : undefined;
      start = menuWindowStart(menuLines.length, transcriptHeight, focus, errorLine);
    }
    slice = menuLines.slice(start, start + transcriptHeight);
  } else {
    const allLines = buildTranscriptLines(opts, cols, cache);
    const maxOffset = Math.max(0, allLines.length - transcriptHeight);
    offset = Math.min(Math.max(0, opts.scrollOffset), maxOffset);
    const start = Math.max(0, allLines.length - transcriptHeight - offset);
    slice = allLines.slice(start, start + transcriptHeight);
  }
  for (let i = 0; i < transcriptHeight; i++) {
    const sourceRow = headerRows + i;
    if (sourceRow < ruleTopRow) lines[sourceRow] = slice[i] ?? "";
  }
  if (commandPaletteMatches.length > 0 && transcriptHeight > 0) {
    const maxRows = Math.min(commandPaletteMatches.length, transcriptHeight, 4);
    const showSummary = commandPaletteMatches.length > maxRows && maxRows > 1;
    const listed = showSummary ? maxRows - 1 : maxRows;
    const startRow = ruleTopRow - maxRows;
    const paletteWidth = Math.max(1, cols - MARGIN * 2 - 2);
    const nameColumn = Math.min(17, paletteWidth);
    const descWidth = Math.max(0, paletteWidth - nameColumn - 1);
    for (let i = 0; i < listed; i++) {
      const command = commandPaletteMatches[i]!;
      const name = truncateToWidth(command.name, nameColumn).padEnd(nameColumn, " ");
      const desc = descWidth > 0 ? truncateToWidth(command.description, descWidth) : "";
      lines[startRow + i] = `${margin}  ${style.bold(style.brand(name))}${desc ? ` ${style.muted(desc)}` : ""}`;
    }
    if (showSummary) {
      const hidden = commandPaletteMatches.length - listed;
      const summary = truncateToWidth(
        `+${hidden} more command${hidden === 1 ? "" : "s"}`,
        paletteWidth,
      );
      lines[startRow + listed] = `${margin}  ${style.muted(summary)}`;
    }
  }

  // Bottom input box and footer.
  const rule = style.border("─".repeat(cols));
  lines[ruleTopRow] = rule;
  lines[ruleTopRow + inputRows + 1] = rule;

  let cursorRow = ruleTopRow + 1;
  let cursorCol = MARGIN + 2;
  let cursorVisible = false;
  const avail = Math.max(1, cols - MARGIN * 2 - 2);
  const promptStyled = style.bold(style.accent(">"));
  if (questionActive) {
    if (questionInput) {
      const chars = inputChars;
      const cursor = Math.min(Math.max(0, questionInput.cursor), chars.length);
      const window = fitInputWindow(chars, cursor, avail);
      lines[ruleTopRow + 1] = `${margin}${promptStyled} ${window.text}`;
      cursorRow = ruleTopRow + 1;
      cursorCol = MARGIN + 2 + window.cursorWidth;
      cursorVisible = true;
    } else {
      lines[ruleTopRow + 1] = `${margin}${promptStyled} ${style.muted(truncateToWidth("answer question", avail))}`;
    }
  } else if (opts.menu) {
    lines[ruleTopRow + 1] = `${margin}${promptStyled} ${style.muted(truncateToWidth(opts.menu.label ?? "provider menu", avail))}`;
  } else if (opts.updating) {
    const progress = truncateToWidth(
      `updating: ${cleaner(opts.updateProgress ?? "checking for updates...")}`,
      avail,
    );
    lines[ruleTopRow + 1] = `${margin}${promptStyled} ${style.muted(progress)}`;
  } else if (opts.busy) {
    let workingStyled = style.muted(truncateToWidth("working...", avail));
    if (opts.activeTool) {
      const rawName = sanitizeTerminalText(opts.activeTool.name).replace(/\s+/g, " ").trim();
      const rawTarget = sanitizeTerminalText(opts.activeTool.target).replace(/\s+/g, " ").trim();
      const nameText = truncateToWidth(rawName || "tool", avail);
      const remaining = Math.max(0, avail - displayWidth(nameText) - 1);
      const targetText = remaining > 0 ? truncateToWidth(rawTarget, remaining) : "";
      workingStyled = targetText
        ? `${style.bold(nameText)} ${style.muted(targetText)}`
        : style.bold(nameText);
    }
    lines[ruleTopRow + 1] = `${margin}${promptStyled} ${workingStyled}`;
  } else if (opts.inputText.length === 0) {
    const placeholder = opts.setupRequired
      ? "Run /provider to connect a provider..."
      : INPUT_PLACEHOLDER;
    lines[ruleTopRow + 1] = `${margin}${promptStyled} ${style.muted(truncateToWidth(placeholder, avail))}`;
    cursorRow = ruleTopRow + 1;
    cursorCol = MARGIN + 2;
    cursorVisible = true;
  } else {
    const chars = inputChars;
    const linesForInput = splitInputLines(chars);
    const cursor = Math.min(Math.max(0, opts.inputCursor), chars.length);
    let cursorLine = 0;
    let cursorOffset = 0;
    for (let index = 0; index < cursor; index++) {
      if (chars[index] === "\n") {
        cursorLine++;
        cursorOffset = 0;
      } else {
        cursorOffset++;
      }
    }
    let startLine = Math.max(0, cursorLine - inputRows + 1);
    if (startLine + inputRows > linesForInput.length) {
      startLine = Math.max(0, linesForInput.length - inputRows);
    }
    for (let rowIndex = 0; rowIndex < inputRows; rowIndex++) {
      const logical = startLine + rowIndex;
      const lineChars = linesForInput[logical] ?? [];
      let display: string;
      if (logical === cursorLine) {
        const window = fitInputWindow(lineChars, Math.min(cursorOffset, lineChars.length), avail);
        display = window.text;
        cursorRow = ruleTopRow + 1 + rowIndex;
        cursorCol = MARGIN + 2 + window.cursorWidth;
        cursorVisible = true;
      } else {
        display = fitInputWindow(lineChars, 0, avail).text;
      }
      const glyph = logical === 0 ? promptStyled : " ";
      lines[ruleTopRow + 1 + rowIndex] = `${margin}${glyph} ${display}`;
    }
  }

  // Footer left/right. Busy tool/retry status and menu hints take the full
  // footer width so notices stay readable even in an 80-column terminal.
  const showRight = !opts.menu && !questionActive && !(opts.busy && (opts.retryInfo || opts.activeTool));
  const rightAllowed = showRight ? Math.max(0, cols - MARGIN * 2) : 0;
  const modeText = cleaner(opts.info.mode);
  const modeFit = showRight ? truncateToWidth(modeText, rightAllowed) : "";
  const sep = " · ";
  const modelText =
    cleaner(opts.info.model) + (opts.info.effort ? ` · effort ${cleaner(opts.info.effort)}` : "");
  const modelAllowed = rightAllowed - displayWidth(modeFit) - displayWidth(sep);
  const modelFit =
    showRight && modelAllowed > 0 ? truncateToWidth(modelText, modelAllowed) : "";
  let contextFit = false;
  const contextText = opts.info.context ? cleaner(opts.info.context) : "";
  if (showRight && contextText) {
    const used = displayWidth(modeFit) + (modelFit ? displayWidth(sep) + displayWidth(modelFit) : 0);
    contextFit = used + displayWidth(sep) + displayWidth(contextText) <= rightAllowed;
  }
  let rightStyled = modelFit
    ? `${style.warn(modeFit)}${style.muted(sep)}${style.muted(modelFit)}`
    : showRight
      ? style.warn(modeFit)
      : "";
  if (contextFit) {
    const contextStyle =
      opts.info.contextTone === "err"
        ? style.err
        : opts.info.contextTone === "warn"
          ? style.warn
          : style.muted;
    rightStyled += `${style.muted(sep)}${contextStyle(contextText)}`;
  }
  const rightWidth =
    displayWidth(modeFit) +
    (modelFit ? displayWidth(sep) + displayWidth(modelFit) : 0) +
    (contextFit ? displayWidth(sep) + displayWidth(contextText) : 0);

  let leftPlain: string;
  let leftStyled: string;
  if (questionActive) {
    leftPlain = opts.question!.hint;
    leftStyled = style.muted(leftPlain);
  } else if (opts.updating) {
    const frame = SPINNER[opts.spinner % SPINNER.length] ?? "-";
    const label = "updating... · ctrl+c cancel";
    leftPlain = `${frame} ${label}`;
    leftStyled = `${style.accent(frame)} ${style.muted(label)}`;
  } else if (opts.menu) {
    leftPlain = opts.menu.hint;
    leftStyled = style.muted(opts.menu.hint);
  } else if (opts.busy) {
    const frame = SPINNER[opts.spinner % SPINNER.length] ?? "-";
    const elapsed =
      opts.busyElapsedMs !== undefined && Number.isFinite(opts.busyElapsedMs) && opts.busyElapsedMs > 0
        ? ` · ${formatDuration(opts.busyElapsedMs)}`
        : "";
    if (opts.retryInfo) {
      const notice = formatRetryNotice(opts.retryInfo);
      const tail = " · ctrl+c interrupt";
      leftPlain = `${frame} ${notice}${tail}${elapsed}`;
      leftStyled = `${style.accent(frame)} ${style.warn(notice)}${style.muted(tail)}${style.muted(elapsed)}`;
    } else if (opts.activeTool) {
      const name = sanitizeTerminalText(opts.activeTool.name).replace(/\s+/g, " ").trim() || "tool";
      const extra =
        opts.activeToolCount !== undefined && opts.activeToolCount > 1
          ? ` +${opts.activeToolCount - 1} more`
          : "";
      const label = `${name}${extra} running... · ctrl+c interrupt${elapsed}`;
      leftPlain = `${frame} ${label}`;
      leftStyled = `${style.accent(frame)} ${style.muted(label)}`;
    } else {
      const label = `working... · ctrl+c interrupt${elapsed}`;
      leftPlain = `${frame} ${label}`;
      leftStyled = `${style.accent(frame)} ${style.muted(label)}`;
    }
  } else if (opts.hintArmed) {
    leftPlain = "Press Ctrl-C again to exit";
    leftStyled = style.warn(leftPlain);
  } else if (offset > 0) {
    const label = `scrolled ${offset} ${offset === 1 ? "line" : "lines"} · PgDn bottom`;
    leftPlain = `^ ${label}`;
    leftStyled = `${style.accent("^")} ${style.muted(label)}`;
  } else {
    const slashMatches = commandPaletteMatches;
    if (slashMatches.length === 1) {
      const match = slashMatches[0]!;
      const label = `${match.name} - ${match.description}`;
      leftPlain = `tab ${label}`;
      leftStyled = `${style.accent("tab")} ${style.muted(label)}`;
    } else if (slashMatches.length > 1) {
      const label = `tab complete · ${slashMatches.map((command) => command.name).join(" ")}`;
      leftPlain = label;
      leftStyled = `${style.accent("tab complete")}${style.muted(` · ${slashMatches.map((command) => command.name).join(" ")}`)}`;
    } else if (opts.inputText.length === 0) {
      leftPlain = "? /help for commands";
      leftStyled = `${style.bold(style.accent("?"))} ${style.muted("/help for commands")}`;
    } else {
      leftPlain = "/help for commands";
      leftStyled = style.muted("/help for commands");
    }
  }
  let leftWidth = displayWidth(leftPlain);
  if (leftWidth + rightWidth + 1 > cols - MARGIN * 2) {
    const maxLeft = cols - MARGIN * 2 - rightWidth - 1;
    if (maxLeft <= 0) {
      leftPlain = "";
      leftStyled = "";
      leftWidth = 0;
    } else {
      leftPlain = truncateToWidth(leftPlain, maxLeft);
      leftStyled = style.muted(leftPlain);
      leftWidth = displayWidth(leftPlain);
    }
  }
  const gap = Math.max(0, cols - MARGIN * 2 - leftWidth - rightWidth);
  lines[ruleTopRow + inputRows + 2] = `${margin}${leftStyled}${" ".repeat(gap)}${rightStyled}`;

  return {
    lines,
    cursorRow,
    cursorCol,
    cursorVisible,
    transcriptHeight,
    scrollOffset: offset,
  };
}

export interface TuiUsageSource {
  fetch: (provider: string, signal?: AbortSignal) => Promise<UsageSnapshot>;
  intervalMs?: number;
}

export interface TuiOptions {
  agent: Agent;
  style: Style;
  info: TuiHeaderInfo;
  runtime: ReplRuntime;
  notes?: string[];
  usage?: TuiUsageSource;
  /** Start with the first-run setup prompt and block turns until a provider is connected. */
  setupRequired?: boolean;
  /** Optional provider to preselect in setup mode. */
  setupProvider?: string;
}

function helpNotice(
  customCommands: readonly TuiCommand[] = [],
): Omit<Extract<TuiItem, { kind: "notice" }>, "kind"> {
  const lines = [
    "SETUP /provider [name] [model]",
    "/model [id] · /effort [level]",
    "/usage · /brain [q|recent|status]",
    "/update [auto on|off] · /fallback",
    "CHAT /mode [auto|plan|ask] · /status",
    "/compact · /diff · /undo [n]",
    "/redo [n] · /export [path]",
    "SESSION /sessions · /copy · /help",
    "/clear · /sandbox [on|off]",
    "/allow-sensitive [on|off] · /exit",
    "KEYS ? help · tab complete",
    "shift+tab auto/plan/ask · enter send",
    "ctrl+j newline · pgup/pgdn scroll",
    "ctrl+c interrupt · ctrl+d exit",
  ];
  if (customCommands.length > 0) {
    const shown = customCommands.slice(0, 8).map((command) => command.name);
    const more = customCommands.length > 8 ? ` +${customCommands.length - 8} more` : "";
    lines.splice(10, 0, `CUSTOM ${shown.join(" ")}${more}`);
  }
  return {
    title: "Commands",
    lines,
    footer: "esc to dismiss",
    tone: "brand",
  };
}

/** Maps a single-key TUI shortcut to a slash command (currently ? opens help). */
export function applyTuiShortcut(model: TuiModel, key: TuiKey): string | null {
  if (model.busy) return null;
  if (key.name === "text" && key.text === "?" && model.inputText().length === 0) {
    model.hintArmed = false;
    return "/help";
  }
  return null;
}

export interface TuiCommandAgent {
  readonly messages: readonly Message[];
  getMode(): Mode;
  setMode(mode: Mode): void;
  setModel(model: string): void;
  setEffort(effort?: Effort): void;
  getChanges(): AgentChange[];
  setAllowSensitive(allow: boolean): void;
  setBashSandbox(enabled: boolean): void;
  estimateContextTokens(): number;
  getUndoCount?(): number;
  getRedoCount?(): number;
  getFallback?(): { name: string; model: string } | undefined;
}

export interface TuiUsageContext {
  readonly snapshot?: UsageSnapshot;
  readonly error?: string;
  refresh?: () => Promise<void>;
}

export interface TuiCommandContext {
  agent: TuiCommandAgent;
  info: TuiHeaderInfo;
  runtime: ReplRuntime;
  model: TuiModel;
  write: (data: string) => void;
  finish: (code: number) => void;
  clearConversation: () => Promise<void> | void;
  now?: () => number;
  usage?: TuiUsageContext;
  onProviderChanged?: (provider: string) => void;
  openProviderMenu?: (startInForm?: boolean) => void;
  openModelMenu?: () => void;
  openSessionMenu?: (query?: string) => void;
  onUpdateProgress?: () => void;
  undo?: (count?: number) => Promise<{
    restored: string[];
    remaining: number;
    redoAvailable?: number;
  }>;
  redo?: (count?: number) => Promise<{ restored: string[]; remaining: number }>;
  commands?: readonly TuiCommand[];
  compactConversation?: () => Promise<{
    before: number;
    after: number;
    summarized: number;
    kept: number;
  }>;
}

function parseOnOff(arg: string): boolean | null {
  const lower = arg.toLowerCase();
  if (["on", "true", "1", "yes"].includes(lower)) return true;
  if (["off", "false", "0", "no"].includes(lower)) return false;
  return null;
}

export async function applySessionResume(opts: {
  id: string;
  secrets: string[];
  noSession: boolean;
  store: Pick<SessionStore, "load" | "attach">;
  agent: Pick<Agent, "loadMessages" | "setSession" | "setSessionId">;
  runtime: Pick<ReplRuntime, "session">;
}): Promise<LoadedSession> {
  const loaded = await opts.store.load(opts.id, opts.secrets);
  if (!loaded) throw new Error(`session not found: ${opts.id}`);
  opts.agent.loadMessages(loaded.messages);
  if (opts.noSession) {
    opts.agent.setSession(undefined);
    opts.agent.setSessionId(ephemeralProviderSessionId());
    opts.runtime.session = undefined;
  } else {
    const writer = opts.store.attach(opts.id, opts.secrets);
    opts.agent.setSession(writer);
    opts.agent.setSessionId(providerSessionId(opts.id));
    opts.runtime.session = writer;
  }
  return loaded;
}

export async function switchTuiProvider(
  ctx: TuiCommandContext,
  providerName: string,
  providerModel?: string,
): Promise<{ provider: string; model: string }> {
  const { runtime, agent, info } = ctx;
  if (!runtime.switchProvider) throw new Error("provider switching is not available");
  const result = await runtime.switchProvider(providerName, providerModel);
  runtime.provider = result.provider;
  runtime.model = result.model;
  info.model = `${runtime.provider}/${result.model}`;
  agent.setModel(result.model);
  runtime.rememberModel?.(result.provider, result.model);
  ctx.onProviderChanged?.(result.provider);
  if (result.provider !== "opencode-go") {
    info.usage = undefined;
  } else if (ctx.usage?.snapshot) {
    info.usage = `${formatUsageCompact(ctx.usage.snapshot)}${ctx.usage.error ? " (stale)" : ""}`;
  } else {
    info.usage = undefined;
  }
  return result;
}

function switchErrorMessage(providerName: string, error: unknown, mode?: string): string {
  const message = errorMessage(error);
  if (!/no model selected/i.test(message)) return message;
  return mode === "key"
    ? `provider "${providerName}" needs a model: enter it in the Model field and press Enter`
    : `provider "${providerName}" needs a model: use /provider ${providerName} <model>`;
}

/**
 * Handles a provider selection from the interactive menu. Keeps the menu open
 * with an inline error on failure (for example a custom provider without a
 * default model), and returns true when the menu may close.
 */
export async function switchProviderFromMenu(
  menu: ProviderMenu,
  ctx: TuiCommandContext,
  providerName: string,
  providerModel?: string,
): Promise<boolean> {
  try {
    await switchTuiProvider(ctx, providerName, providerModel);
    ctx.model.addNotice({
      title: "Provider",
      lines: [`switched to ${ctx.info.model}`],
      footer: "session metadata keeps its original provider/model",
      tone: "brand",
    });
    return true;
  } catch (error) {
    menu.setError(switchErrorMessage(providerName, error, menu.mode));
    return false;
  }
}

/** Applies a model id to the current provider and updates the header. */
export function setTuiModel(
  ctx: Pick<TuiCommandContext, "agent" | "runtime" | "info">,
  modelId: string,
): string {
  const next = modelId.trim();
  ctx.agent.setModel(next);
  ctx.runtime.model = next;
  ctx.info.model = `${ctx.runtime.provider}/${next}`;
  ctx.runtime.rememberModel?.(ctx.runtime.provider, next);
  return ctx.info.model;
}

/**
 * Connects a provider with an API key entered from the menu. The key is kept
 * in memory for this session only (via runtime.setSessionKey), then the
 * provider is switched immediately.
 */
export async function connectProviderFromMenu(
  menu: ProviderMenu,
  ctx: TuiCommandContext,
  request: { name: string; apiKeyEnv: string; apiKey: string; model?: string },
): Promise<"connected" | "error" | "unavailable"> {
  if (!ctx.runtime.setSessionKey || !ctx.runtime.switchProvider) {
    menu.setError("connecting providers is not available");
    return "unavailable";
  }
  const previousKey = ctx.runtime.getSessionKey?.(request.apiKeyEnv);
  try {
    ctx.runtime.setSessionKey(request.apiKeyEnv, request.apiKey);
  } catch (error) {
    menu.setError(errorMessage(error));
    return "error";
  }
  try {
    await switchTuiProvider(ctx, request.name, request.model);
  } catch (error) {
    try {
      if (previousKey !== undefined) {
        ctx.runtime.setSessionKey?.(request.apiKeyEnv, previousKey);
      } else {
        ctx.runtime.clearSessionKey?.(request.apiKeyEnv);
      }
    } catch {
      // Keep the original provider switch error; the key exists in memory only.
    }
    menu.setError(switchErrorMessage(request.name, error, menu.mode));
    return "error";
  }
  let keychainSaved = false;
  let persistError: string | undefined;
  if (ctx.runtime.persistSessionKey) {
    try {
      ctx.runtime.persistSessionKey(request.apiKeyEnv);
      keychainSaved = true;
    } catch (error) {
      persistError = errorMessage(error);
    }
  }
  menu.keyInput = "";
  menu.pendingProvider = undefined;
  ctx.model.addNotice({
    title: "Provider",
    lines: [
      `connected to ${ctx.info.model}`,
      keychainSaved
        ? `API key ${request.apiKeyEnv} saved to OS keychain`
        : `API key ${request.apiKeyEnv} kept in memory for this session only`,
    ],
    footer: keychainSaved
      ? "env vars still take precedence; use --no-keychain to disable OS keychain"
      : "set the environment variable before starting kern next time",
    tone: "brand",
  });
  if (persistError) {
    ctx.model.addError(`connected, but API key was not saved to OS keychain: ${persistError}`);
  }
  return "connected";
}

export async function fetchModelsFromMenu(
  menu: ProviderMenu,
  ctx: TuiCommandContext,
  request: ModelFetchRequest,
  signal?: AbortSignal,
): Promise<"loaded" | "error" | "unavailable" | "aborted"> {
  if (signal?.aborted) {
    menu.cancelModelFetch();
    return "aborted";
  }
  if (!ctx.runtime.fetchModels) {
    menu.setModelError("fetching models is not available");
    return "unavailable";
  }
  menu.beginModelFetch();
  try {
    const result = await ctx.runtime.fetchModels(request, signal);
    if (signal?.aborted) {
      menu.cancelModelFetch();
      return "aborted";
    }
    menu.setModels(result.models, result.total, result.truncated);
    return "loaded";
  } catch (error) {
    if (signal?.aborted) {
      menu.cancelModelFetch();
      return "aborted";
    }
    menu.setModelError(errorMessage(error));
    return "error";
  }
}

export async function fetchProviderModelsForMenu(
  menu: ProviderMenu,
  ctx: TuiCommandContext,
  providerName: string,
  signal?: AbortSignal,
  options?: { refresh?: boolean },
): Promise<"loaded" | "error" | "unavailable" | "aborted"> {
  if (signal?.aborted) {
    menu.cancelModelFetch();
    return "aborted";
  }
  if (!ctx.runtime.fetchProviderModels) {
    menu.setModelError("fetching models is not available");
    return "unavailable";
  }
  menu.beginModelFetch();
  try {
    const result = await ctx.runtime.fetchProviderModels(providerName, signal, options);
    if (signal?.aborted) {
      menu.cancelModelFetch();
      return "aborted";
    }
    menu.setPickerModels(result.models, result.total, result.truncated, result.metadata);
    return "loaded";
  } catch (error) {
    if (signal?.aborted) {
      menu.cancelModelFetch();
      return "aborted";
    }
    menu.setModelError(errorMessage(error));
    return "error";
  }
}

export async function runTuiCommand(text: string, ctx: TuiCommandContext): Promise<void> {
  const trimmed = text.trim();
  const space = trimmed.search(/\s/);
  const command = space < 0 ? trimmed : trimmed.slice(0, space);
  const arg = space < 0 ? "" : trimmed.slice(space + 1).trim();
  const { model, runtime, agent, info } = ctx;

  switch (command) {
    case "/exit":
    case "/quit":
      ctx.finish(0);
      return;
    case "/help":
      model.addNotice(helpNotice(ctx.commands));
      return;
    case "/clear":
      await ctx.clearConversation();
      return;
    case "/provider": {
      if (!arg) {
        if (ctx.openProviderMenu) {
          ctx.openProviderMenu(false);
          return;
        }
        const choices = runtime.listProviders?.();
        if (!choices) {
          model.addError("provider switching is not available");
          return;
        }
        const visible = choices.filter((choice) => choice.available || choice.name === runtime.provider);
        model.addNotice({
          title: "Providers",
          lines:
            visible.length > 0
              ? visible.map(
                  (choice) =>
                    `${choice.name === runtime.provider ? "*" : " "} ${choice.name}  ${choice.defaultModel || "(set model)"}${choice.available ? "" : "  (not configured)"}`,
                )
              : ["No configured providers."],
          footer: "use /provider <name> [model]",
          tone: "brand",
        });
        return;
      }
      if (arg === "add") {
        if (ctx.openProviderMenu) {
          ctx.openProviderMenu(true);
          return;
        }
        model.addError("adding providers is not available");
        return;
      }
      const parts = arg.split(/\s+/);
      if (parts.length > 2) {
        model.addError("usage: /provider <name> [model]");
        return;
      }
      const providerName = parts[0] ?? "";
      const providerModel = parts[1];
      if (!providerName) {
        model.addError("usage: /provider <name> [model]");
        return;
      }
      if (!runtime.switchProvider) {
        model.addError("provider switching is not available");
        return;
      }
      try {
        await switchTuiProvider(ctx, providerName, providerModel);
        model.addNotice({
          title: "Provider",
          lines: [`switched to ${info.model}`],
          footer: "session metadata keeps its original provider/model",
          tone: "brand",
        });
      } catch (error) {
        model.addError(errorMessage(error));
      }
      return;
    }
    case "/mode": {
      const next = parseTuiModeArg(arg);
      if (next === null) {
        model.addError("usage: /mode [auto|plan|ask]");
        return;
      }
      if (next === undefined) {
        const current = agent.getMode();
        const tools = runtime.brain ? ", brain_search" : "";
        model.addNotice({
          title: `Mode: ${current}`,
          lines: [
            current === "plan"
              ? `plan is read-only: read, grep, glob${tools} and question are available`
              : current === "ask"
                ? `ask mode: read, grep, glob${tools} and question run directly; write, edit and bash ask for approval`
                : "auto mode: read, write, edit, bash, grep, glob and question are available",
            "use /mode auto, /mode plan or /mode ask",
          ],
          footer: "esc to dismiss",
          tone: current === "auto" ? "brand" : "warn",
        });
        return;
      }
      setTuiMode({ agent, info, model, brainEnabled: runtime.brain !== undefined }, next);
      return;
    }
    case "/effort": {
      if (!arg) {
        model.addNotice({
          title: "Effort",
          lines: [
            `current: ${runtime.effort ?? "off (provider default)"}`,
            "use /effort low|medium|high|off",
          ],
          footer: "esc to dismiss",
          tone: "brand",
        });
        return;
      }
      if (/\s/.test(arg)) {
        model.addError("usage: /effort [low|medium|high|off]");
        return;
      }
      const parsed = parseEffort(arg);
      if (parsed === undefined) {
        model.addError("usage: /effort [low|medium|high|off]");
        return;
      }
      const effort: Effort | undefined = parsed === "off" ? undefined : parsed;
      runtime.effort = effort;
      agent.setEffort(effort);
      info.effort = effort;
      model.addNotice({
        title: "Effort",
        lines: [
          effort
            ? `effort set to ${effort} for this run`
            : "effort disabled (provider default)",
        ],
        footer: effort
          ? "mapping: OpenAI reasoning_effort · Anthropic output_config.effort"
          : "esc to dismiss",
        tone: "brand",
      });
      return;
    }
    case "/update": {
      if (model.updating) {
        model.addError("an update is already running");
        return;
      }
      if (!arg) {
        if (!runtime.update) {
          model.addError("updating is not available");
          return;
        }
        const controller = new AbortController();
        model.updating = true;
        model.updateProgress = "checking for updates...";
        model.updateAbort = controller;
        try {
          const result = await runtime.update({
            signal: controller.signal,
            onProgress: (message) => {
              if (model.updateAbort !== controller) return;
              model.updateProgress = message;
              ctx.onUpdateProgress?.();
            },
          });
          model.addNotice({
            title: "Update",
            lines: updateResultLines(result),
            tone: result.status === "skipped" ? "warn" : "brand",
          });
        } catch (error) {
          model.addError(
            controller.signal.aborted ? "update cancelled" : `update failed: ${errorMessage(error)}`,
          );
        } finally {
          if (model.updateAbort === controller) {
            model.updating = false;
            model.updateProgress = undefined;
            model.updateAbort = undefined;
          }
        }
        return;
      }
      const parts = arg.split(/\s+/).filter(Boolean);
      if (parts[0]?.toLowerCase() !== "auto" || parts.length > 2) {
        model.addError("usage: /update [auto on|off]");
        return;
      }
      if (parts.length === 1) {
        const saved = runtime.getAutoUpdate?.() ?? false;
        const override = runtime.autoUpdateEnvOverride?.();
        model.addNotice({
          title: "Update",
          lines: [
            `auto-update ${saved ? "on" : "off"}`,
            ...(override !== undefined
              ? [`KERN_AUTO_UPDATE=${override ? "1" : "0"} overrides this run`]
              : []),
          ],
          footer: "saved in config.json · use /update auto on|off",
          tone: "brand",
        });
        return;
      }
      const enabled = parseOnOff(parts[1]!);
      if (enabled === null) {
        model.addError("usage: /update [auto on|off]");
        return;
      }
      if (!runtime.setAutoUpdate) {
        model.addError("auto-update setting is not available");
        return;
      }
      try {
        runtime.setAutoUpdate(enabled);
        const override = runtime.autoUpdateEnvOverride?.();
        model.addNotice({
          title: "Update",
          lines: [
            `auto-update ${enabled ? "on" : "off"}`,
            ...(override !== undefined && override !== enabled
              ? [`KERN_AUTO_UPDATE=${override ? "1" : "0"} overrides this run`]
              : []),
          ],
          footer: "saved in config.json",
          tone: "brand",
        });
      } catch (error) {
        model.addError(`could not save auto-update: ${errorMessage(error)}`);
      }
      return;
    }
    case "/usage": {
      const usage = ctx.usage;
      if (runtime.provider !== "opencode-go") {
        model.addNotice({
          title: "Usage",
          lines: ["Provider quota usage is available only for opencode-go."],
          footer: "esc to dismiss",
          tone: "brand",
        });
        return;
      }
      if (!usage) {
        model.addNotice({
          title: "Usage",
          lines: ["Usage fetch is disabled for this run (remove --no-usage or KERN_USAGE=0)."],
          footer: "esc to dismiss",
          tone: "brand",
        });
        return;
      }
      if (!usage.snapshot && usage.refresh) {
        try {
          await usage.refresh();
        } catch (error) {
          model.addError(`usage: ${errorMessage(error)}`);
          return;
        }
      }
      const snapshot = usage.snapshot;
      if (snapshot) {
        const lines = formatUsageDetail(snapshot, ctx.now?.() ?? Date.now());
        if (usage.error) lines.push(`last refresh failed: ${usage.error}; showing last known values`);
        model.addNotice({
          title: "Usage",
          lines,
          footer: `${formatUsageCompact(snapshot)} · remaining OpenCode Go quota`,
          tone: snapshot.limited || Boolean(usage.error) ? "warn" : "brand",
        });
      } else if (usage.error) {
        model.addError(`usage: ${usage.error}`);
      } else {
        model.addNotice({
          title: "Usage",
          lines: ["No usage data available."],
          footer: "esc to dismiss",
          tone: "brand",
        });
      }
      return;
    }
    case "/model": {
      if (!arg) {
        if (ctx.openModelMenu) {
          ctx.openModelMenu();
          return;
        }
        model.addNotice({
          title: "Model",
          lines: [
            `current: ${info.model}`,
            `provider: ${runtime.provider}`,
            "use /model <id> to switch for this run",
          ],
          footer: "esc to dismiss",
          tone: "brand",
        });
        return;
      }
      if (/\s/.test(arg)) {
        model.addError("usage: /model [model id]");
        return;
      }
      const prefix = `${runtime.provider}/`;
      const nextModel = arg.startsWith(prefix) ? arg.slice(prefix.length) : arg;
      if (!nextModel) {
        model.addError("usage: /model [model id]");
        return;
      }
      const label = setTuiModel(ctx, nextModel);
      model.addNotice({
        title: "Model",
        lines: [`model set to ${label} for this run`],
        footer: "saved session metadata keeps its original model",
        tone: "brand",
      });
      return;
    }
    case "/brain": {
      if (!runtime.brain) {
        model.addNotice({
          title: "Second Brain",
          lines: [
            "disabled",
            "start kern with --brain or KERN_BRAIN=1 to enable recall",
          ],
          footer: "esc to dismiss",
          tone: "brand",
        });
        return;
      }
      try {
        let lines: string[];
        let footer = "esc to dismiss";
        if (!arg || arg === "status") {
          const health = await runtime.brain.health();
          lines = [
            `enabled · ${runtime.brain.config.url}`,
            `reachable${health.version ? ` · v${health.version}` : ""}`,
            "use /brain <query> to search or /brain recent to list sessions",
          ];
        } else if (arg === "recent") {
          lines = formatBrainRecentLines(runtime.brain.config.url, await runtime.brain.recent(8)).slice(0, 20);
          footer = "esc to dismiss · /brain <query> to search";
        } else {
          lines = formatBrainSearchLines(runtime.brain.config.url, await runtime.brain.search(arg, 5)).slice(0, 24);
          footer = "esc to dismiss · /brain recent to list sessions";
        }
        model.addNotice({ title: "Second Brain", lines, footer, tone: "brand" });
      } catch (error) {
        model.addError(`brain failed: ${errorMessage(error)}`);
      }
      return;
    }
    case "/compact": {
      if (!ctx.compactConversation) {
        model.addError("compacting is not available");
        return;
      }
      try {
        const result = await ctx.compactConversation();
        const context = formatContextUsage(
          result.after,
          ctx.runtime.getContextLimit?.(runtime.provider, runtime.model),
        );
        model.addNotice({
          title: "Compact",
          lines: [
            `summarized ${plural(result.summarized, "older message")} · kept ${result.kept}`,
            `context: ${formatContextUsage(result.before, ctx.runtime.getContextLimit?.(runtime.provider, runtime.model))} -> ${context}`,
          ],
          footer: "summary replaces older messages in this session",
          tone: "brand",
        });
      } catch (error) {
        model.addError(`compact failed: ${errorMessage(error)}`);
      }
      return;
    }
    case "/status": {
      const mode = agent.getMode();
      const session = runtime.noSession ? "disabled (--no-session)" : (runtime.session?.id ?? "none");
      const tokens = agent.estimateContextTokens ? agent.estimateContextTokens() : 0;
      const limit = runtime.getContextLimit?.(runtime.provider, runtime.model);
      const lines = [
        `mode: ${mode} (shift+tab cycles auto/plan/ask)`,
        `model: ${info.model}`,
        `cwd: ${runtime.cwd}`,
        `session: ${session}`,
        `messages: ${agent.messages.length}`,
        `context: ${formatContextUsage(tokens, limit)}`,
        `effort: ${runtime.effort ?? "off (provider default)"}`,
        ...(agent.getUndoCount && agent.getRedoCount
          ? [
              `checkpoints: ${agent.getUndoCount()} undo · ${agent.getRedoCount()} redo (write/edit only; bash not tracked)`,
            ]
          : []),
        ...(agent.getFallback?.()
          ? [`fallback: ${agent.getFallback()!.name}/${agent.getFallback()!.model}`]
          : []),
        `usage: ${formatUsageSummary(model.stats, ctx.now?.() ?? Date.now())}`,
        `sensitive paths: ${runtime.allowSensitive ? "allowed" : "blocked (use /allow-sensitive)"}`,
        `bash sandbox: ${runtime.bashSandbox ? "on" : "off (use /sandbox on)"}`,
      ];
      if (info.usage) lines.push(`quota: ${info.usage}`);
      if (model.retryInfo) lines.push(`retry: ${formatRetryNotice(model.retryInfo)}`);
      if (model.activeTool) lines.push(`running: ${model.activeTool.name} ${model.activeTool.target}`.trim());
      model.addNotice({ title: "Status", lines, footer: "esc to dismiss", tone: "brand" });
      return;
    }
    case "/diff": {
      const changes = agent.getChanges();
      model.addNotice({
        title: "Changed files",
        lines:
          changes.length > 0
            ? changes.map((change) => `${change.path}  +${change.added} -${change.removed}`)
            : ["No files changed in this session yet."],
        footer: changes.length > 0 ? "tracked write/edit tools this session" : "edit/write tools will be listed here",
        tone: "brand",
      });
      return;
    }
    case "/export": {
      try {
        const result = await exportTranscript({
          cwd: runtime.cwd,
          messages: agent.messages,
          secrets: runtime.secrets,
          ...(arg ? { target: arg } : {}),
          ...(runtime.session?.id ? { sessionId: runtime.session.id } : {}),
          provider: runtime.provider,
          model: runtime.model,
          allowSensitive: runtime.allowSensitive,
        });
        model.addNotice({
          title: "Exported",
          lines: [
            `saved ${plural(result.messages, "message")} to ${sanitizeTerminalText(result.path)}`,
            `${result.bytes} bytes · markdown transcript inside the workspace`,
          ],
          footer: "source files are not included",
          tone: "brand",
        });
      } catch (error) {
        model.addError(`export failed: ${errorMessage(error)}`);
      }
      return;
    }
    case "/undo": {
      if (!ctx.undo) {
        model.addError("undo is not available");
        return;
      }
      let count = 1;
      if (arg) {
        if (!/^\d+$/.test(arg) || Number(arg) < 1 || Number(arg) > 50) {
          model.addError("usage: /undo [count 1..50]");
          return;
        }
        count = Number(arg);
      }
      try {
        const result = await ctx.undo(count);
        model.addNotice({
          title: "Undo",
          lines: [
            `restored ${plural(result.restored.length, "file")}: ${result.restored.join(", ")}`,
            `${result.remaining} undoable change${result.remaining === 1 ? "" : "s"} left in this session`,
            ...(result.redoAvailable
              ? [`${result.redoAvailable} redoable change${result.redoAvailable === 1 ? "" : "s"} available with /redo`]
              : []),
          ],
          footer: "session-only checkpoints before write/edit; bash changes are not tracked",
          tone: "brand",
        });
      } catch (error) {
        model.addError(`undo failed: ${errorMessage(error)}`);
      }
      return;
    }
    case "/redo": {
      if (!ctx.redo) {
        model.addError("redo is not available");
        return;
      }
      let count = 1;
      if (arg) {
        if (!/^\d+$/.test(arg) || Number(arg) < 1 || Number(arg) > 50) {
          model.addError("usage: /redo [count 1..50]");
          return;
        }
        count = Number(arg);
      }
      try {
        const result = await ctx.redo(count);
        model.addNotice({
          title: "Redo",
          lines: [
            `redid ${plural(result.restored.length, "file")}: ${result.restored.join(", ")}`,
            `${result.remaining} redoable change${result.remaining === 1 ? "" : "s"} left in this session`,
          ],
          footer: "re-applies write/edit checkpoints; new edits clear redo; bash is not tracked",
          tone: "brand",
        });
      } catch (error) {
        model.addError(`redo failed: ${errorMessage(error)}`);
      }
      return;
    }
    case "/fallback": {
      if (!arg) {
        const current = agent.getFallback?.();
        model.addNotice({
          title: "Fallback",
          lines: [
            current ? `current: ${current.name}/${current.model}` : "off (no fallback configured)",
            "use /fallback <provider[/model]> or /fallback off",
          ],
          footer: "fallback is used only if the primary provider fails before output",
          tone: "brand",
        });
        return;
      }
      if (!runtime.setFallback) {
        model.addError("fallback is not available");
        return;
      }
      try {
        const result = runtime.setFallback(arg);
        model.addNotice({
          title: "Fallback",
          lines: [
            result
              ? `fallback set to ${result.name}/${result.model}`
              : "fallback disabled for this run",
          ],
          footer: result
            ? "used only if the primary provider fails before output"
            : "esc to dismiss",
          tone: "brand",
        });
      } catch (error) {
        model.addError(`fallback failed: ${errorMessage(error)}`);
      }
      return;
    }
    case "/sessions": {
      if (ctx.openSessionMenu) {
        ctx.openSessionMenu(arg || undefined);
        return;
      }
      const allSessions = await runtime.store.list(50, runtime.secrets);
      const terms = arg.toLowerCase().split(/\s+/).filter(Boolean);
      const sessions = terms.length
        ? allSessions.filter((session) => {
            const haystack = [
              session.id,
              session.name ?? "",
              session.provider,
              session.model,
              session.cwd,
              session.preview ?? "",
              formatSessionStamp(session.updated),
            ]
              .join(" ")
              .toLowerCase();
            return terms.every((term) => haystack.includes(term));
          })
        : allSessions;
      const currentId = runtime.session?.id;
      model.addNotice({
        title: "Sessions",
        lines:
          sessions.length > 0
            ? sessions.map((session) => {
                const marker = session.id === currentId ? "*" : " ";
                const stamp = formatSessionStamp(session.updated);
                return `${marker} ${session.id}  ${session.provider}/${session.model}  ${plural(session.messages, "msg")}${stamp ? `  ${stamp}` : ""}`;
              })
            : ["No saved sessions yet."],
        footer: sessions.length > 0 ? "resume with: kern --session <id>" : `sessions dir: ${runtime.store.dir}`,
        tone: "brand",
      });
      return;
    }
    case "/copy": {
      const last = model.lastAssistantText();
      if (!last) {
        model.addError("no assistant answer to copy yet");
        return;
      }
      ctx.write(osc52Copy(last));
      model.addNotice({
        title: "Clipboard",
        lines: [`copied last answer (${last.length} chars) via OSC 52`],
        footer: "some terminals require enabling OSC 52 clipboard access",
        tone: "brand",
      });
      return;
    }
    case "/allow-sensitive": {
      const allow = arg === "" ? true : parseOnOff(arg);
      if (allow === null) {
        model.addError("usage: /allow-sensitive [on|off]");
        return;
      }
      runtime.allowSensitive = allow;
      agent.setAllowSensitive(allow);
      model.addNotice({
        title: "Sensitive paths",
        lines: [
          allow
            ? "credential-like paths are now allowed for this session"
            : "credential-like paths are blocked again for this session",
        ],
        footer: "esc to dismiss",
        tone: allow ? "warn" : "brand",
      });
      return;
    }
    case "/sandbox": {
      const enabled = arg === "" ? !runtime.bashSandbox : parseOnOff(arg);
      if (enabled === null) {
        model.addError("usage: /sandbox [on|off]");
        return;
      }
      runtime.bashSandbox = enabled;
      agent.setBashSandbox(enabled);
      model.addNotice({
        title: "Bash sandbox",
        lines: [
          enabled
            ? "bash writes are restricted to the workspace and temp dirs"
            : "bash runs unsandboxed for this session",
        ],
        footer: enabled ? "disable with /sandbox off" : "enable with /sandbox on",
        tone: enabled ? "brand" : "warn",
      });
      return;
    }
    default:
      model.addError(`unknown command: ${sanitizeTerminalText(command)} (try /help)`);
  }
}

export interface TuiTerminalInput {
  isTTY?: boolean;
  setRawMode?: unknown;
}

export interface TuiTerminalOutput {
  isTTY?: boolean;
}

export function shouldUseTui(
  env: Record<string, string | undefined> = process.env,
  stdin: TuiTerminalInput = process.stdin,
  stdout: TuiTerminalOutput = process.stdout,
  platform: string = process.platform,
): boolean {
  if (env.TERM === "dumb") return false;
  if (!stdin.isTTY || !stdout.isTTY) return false;
  if (typeof stdin.setRawMode !== "function") return false;
  if (platform === "win32") {
    const program = (env.TERM_PROGRAM ?? "").toLowerCase();
    const modernWindows =
      Boolean(env.WT_SESSION) ||
      ["vscode", "wezterm", "ghostty"].includes(program) ||
      /xterm|msys|cygwin/i.test(env.TERM ?? "");
    if (!modernWindows) return false;
  }
  return true;
}

/** True while interactive first-run provider setup is still incomplete. */
export function setupBlocksTurn(setupRequired: boolean, provider: string): boolean {
  return setupRequired || provider.trim().length === 0;
}

/** User-facing message when a prompt is submitted before a provider is connected. */
export function setupBlockedMessage(setupRequired: boolean): string {
  return setupRequired
    ? "no provider connected · run /provider or press enter to connect"
    : "no provider connected · use /provider to choose one";
}

/** Ctrl-C closes the provider menu; Esc cancels an in-flight model fetch. */
export function modelFetchCancelAction(
  keyName: string,
): "close" | "cancel" | null {
  if (keyName === "ctrl-c") return "close";
  if (keyName === "esc") return "cancel";
  return null;
}

/** Esc closes an initial picker load, but only cancels a refresh of loaded models. */
export function cancelClosesProviderMenu(
  mode: string | undefined,
  modelCount: number,
  action: "exit" | "close" | "cancel",
): boolean {
  if (action === "exit") return false;
  if (action === "close") return true;
  return mode === "picker" && modelCount === 0;
}

/** Aborts an in-flight /undo prevalidation on Ctrl-C or TUI cleanup. */
export class UndoAbortGuard {
  private controller: AbortController | undefined;

  begin(): AbortSignal {
    this.controller = new AbortController();
    return this.controller.signal;
  }

  abort(): void {
    const controller = this.controller;
    this.controller = undefined;
    controller?.abort();
  }

  /** Handles keys while undoing: Ctrl-C aborts, all other keys are ignored. */
  handleKey(keyName: string, undoing: boolean): "abort" | "skip" | null {
    if (!undoing) return null;
    if (keyName === "ctrl-c") {
      this.abort();
      return "abort";
    }
    return "skip";
  }

  /** Aborts any in-flight undo during terminal cleanup/exit. */
  cleanup(): void {
    this.abort();
  }

  finish(signal: AbortSignal): void {
    if (this.controller?.signal === signal) this.controller = undefined;
  }
}

export async function runTui(opts: TuiOptions): Promise<number> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  let cols = stdout.columns ?? 80;
  let rows = stdout.rows ?? 24;
  const model = new TuiModel();
  const customCommands = await loadCustomCommands(
    opts.runtime.cwd,
    opts.runtime.store.root,
  ).catch(() => []);
  const customCommandUi = customCommandRows(customCommands);
  const startupNotes = opts.notes ?? [];
  for (const note of startupNotes) {
    model.addNotice({ title: "Session", lines: [note], tone: "brand" });
  }
  const parser = new TuiInputParser();
  const decoder = new StringDecoder("utf8");
  const renderCache = createTuiRenderCache();
  let controller: AbortController | undefined;
  let spinnerTimer: ReturnType<typeof setInterval> | undefined;
  let escTimer: ReturnType<typeof setTimeout> | undefined;
  let renderTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let usagePoller: UsagePoller | undefined;
  let providerMenu: ProviderMenu | undefined;
  let sessionMenu: SessionMenu | undefined;
  let sessionBusy = false;
  let setupRequired = Boolean(opts.setupRequired);
  let switchingProvider = false;
  let fetchingModels = false;
  let modelFetchController: AbortController | undefined;
  const usageState: { snapshot?: UsageSnapshot; error?: string } = {};
  let lastFrame: TuiFrame | undefined;
  let finished = false;
  const questionHost = new QuestionHost(() => {
    if (!finished) scheduleRender();
  });
  const approvalHost = new ApprovalHost(() => {
    if (!finished) scheduleRender();
  });
  let restored = false;
  let clearing = false;
  let undoing = false;
  const undoGuard = new UndoAbortGuard();
  let turnStartedAt: number | undefined;
  let wasRaw = false;
  let resolveExit: ((code: number) => void) | undefined;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  opts.info.mode = opts.agent.getMode();

  function refreshContextLabel(): void {
    const used = opts.agent.estimateContextTokens();
    const limit = opts.runtime.getContextLimit?.(opts.runtime.provider, opts.runtime.model);
    opts.info.context = formatContextCompact(used, limit);
    opts.info.contextTone = contextUsageTone(used, limit);
  }

  if (opts.usage) {
    usagePoller = new UsagePoller({
      fetch: opts.usage.fetch,
      getProvider: () => opts.runtime.provider,
      intervalMs: opts.usage.intervalMs,
      isDone: () => finished,
      onUpdate: (state) => {
        usageState.snapshot = state.snapshot;
        usageState.error = state.error ? sanitizeTerminalText(state.error) : undefined;
        if (opts.runtime.provider === "opencode-go" && state.snapshot) {
          opts.info.usage = `${formatUsageCompact(state.snapshot)}${state.error ? " (stale)" : ""}`;
        } else {
          opts.info.usage = undefined;
        }
        scheduleRender();
      },
    });
  }

  function clearRetry(): void {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    model.retryInfo = undefined;
  }

  function showRetry(info: RetryInfo): void {
    if (finished) return;
    model.retryInfo = info;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (finished) return;
      if (model.retryInfo === info) {
        model.retryInfo = undefined;
        safeRender();
      }
    }, Math.max(0, info.delayMs) + 25);
    scheduleRender();
  }

  function writeRestore(): void {
    if (restored) return;
    restored = true;
    try {
      stdout.write("\x1b[?2026l\x1b[0m\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?1049l");
    } catch {
      // output stream already closed
    }
  }

  function render(): void {
    if (finished) return;
    const questionPanel = questionHost.prompt
      ? (() => {
          const panel = questionHost.prompt!.renderPanel(
            cols,
            opts.style,
            questionViewportHeight(rows, Boolean(opts.info.usage)),
          );
          const input = questionHost.prompt!.customInput();
          return input ? { ...panel, input } : panel;
        })()
      : undefined;
    const approvalPanel = approvalHost.model
      ? approvalHost.model.renderPanel(cols, opts.style)
      : undefined;
    const menuPanel =
      approvalPanel ??
      (sessionMenu
        ? sessionMenu.renderPanel(cols, opts.style)
        : providerMenu
          ? providerMenu.renderPanel(
              cols,
              opts.style,
              opts.runtime.listProviders?.() ?? [],
              opts.runtime.provider,
            )
          : undefined);
    const menuLabel = approvalPanel
      ? "approval"
      : sessionMenu
        ? "session menu"
        : providerMenu
          ? providerMenu.mode === "picker"
            ? "model picker"
            : providerMenu.mode === "form"
              ? "add provider"
              : "provider menu"
          : "menu";
    const frame = renderTuiFrame(
      {
        width: cols,
        height: rows,
        style: opts.style,
        info: opts.info,
        items: model.items,
        inputText: model.inputText(),
        inputCursor: model.cursor,
        busy: model.busy,
        updating: model.updating,
        ...(model.updateProgress ? { updateProgress: model.updateProgress } : {}),
        spinner: model.spinner,
        scrollOffset: model.scrollOffset,
        hintArmed: model.hintArmed,
        activeTool: model.activeTool,
        activeToolCount: model.activeToolCount,
        retryInfo: model.retryInfo,
        ...(turnStartedAt !== undefined ? { busyElapsedMs: Date.now() - turnStartedAt } : {}),
        setupRequired,
        ...(customCommandUi.length > 0 ? { commands: customCommandUi } : {}),
        ...(questionPanel ? { question: questionPanel } : {}),
        ...(menuPanel && !questionPanel
          ? {
              menu: {
                lines: menuPanel.lines,
                hint: menuPanel.hint,
                focus: menuPanel.focus,
                label: menuLabel,
                ...(menuPanel.errorLine !== undefined ? { errorLine: menuPanel.errorLine } : {}),
              },
            }
          : {}),
      },
      renderCache,
    );
    lastFrame = frame;
    model.scrollOffset = frame.scrollOffset;
    let output = `\x1b[?2026h\x1b[H${frame.lines.map((line) => `${line}\x1b[K`).join("\r\n")}\x1b[?2026l`;
    if (frame.cursorVisible) {
      output += `\x1b[${frame.cursorRow + 1};${frame.cursorCol + 1}H\x1b[?25h`;
    } else {
      output += "\x1b[?25l";
    }
    stdout.write(output);
  }

  function safeRender(): void {
    if (finished) return;
    try {
      render();
    } catch {
      finish(1);
    }
  }

  function scheduleRender(): void {
    if (finished || renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = undefined;
      if (!finished) safeRender();
    }, 16);
  }

  function askUser(questions: QuestionSpec[], signal?: AbortSignal): Promise<string[][]> {
    model.scrollOffset = 0;
    return questionHost.ask(questions, signal);
  }

  function approveTool(request: ToolApprovalRequest, signal?: AbortSignal): Promise<boolean> {
    model.scrollOffset = 0;
    return approvalHost.ask(request, signal);
  }

  function stopSpinner(): void {
    if (spinnerTimer) clearInterval(spinnerTimer);
    spinnerTimer = undefined;
  }

  function startSpinner(): void {
    stopSpinner();
    spinnerTimer = setInterval(() => {
      if (finished) return;
      if (model.busy || model.updating) {
        model.spinner++;
        safeRender();
      }
    }, 90);
  }

  function cleanup(): void {
    questionHost.dispose();
    approvalHost.dispose();
    opts.agent.setAskUser(undefined);
    opts.agent.setToolApprover(undefined);
    stopSpinner();
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = undefined;
    }
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = undefined;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    modelFetchController?.abort();
    modelFetchController = undefined;
    fetchingModels = false;
    model.updateAbort?.abort();
    model.updateAbort = undefined;
    undoGuard.cleanup();
    usagePoller?.dispose();
    stdin.off("data", onData);
    stdin.off("end", onEnd);
    stdout.off("resize", onResize);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
    process.off("exit", writeRestore);
    try {
      if (typeof stdin.setRawMode === "function") stdin.setRawMode(wasRaw);
    } catch {
      // terminal already gone
    }
    try {
      stdin.pause();
    } catch {
      // stdin already closed
    }
    writeRestore();
  }

  function finish(code = 0): void {
    if (finished) return;
    finished = true;
    model.updateAbort?.abort();
    model.updateAbort = undefined;
    try {
      controller?.abort();
    } catch {
      // ignore abort errors
    }
    try {
      cleanup();
    } catch {
      // cleanup is best-effort; still resolve the exit promise
    }
    resolveExit?.(code);
  }

  async function clearConversation(): Promise<void> {
    if (clearing || model.busy) return;
    clearRetry();
    model.activeTool = undefined;
    model.activeToolCount = 0;
    clearing = true;
    model.busy = true;
    turnStartedAt = Date.now();
    startSpinner();
    safeRender();
    try {
      let next: SessionWriter | undefined;
      if (opts.runtime.session && !opts.runtime.noSession) {
        next = await opts.runtime.store.create(
          { cwd: opts.runtime.cwd, provider: opts.runtime.provider, model: opts.runtime.model },
          opts.runtime.secrets,
        );
      }
      if (finished) return;
      opts.agent.clear();
      if (next) {
        opts.runtime.session = next;
        opts.agent.setSession(next);
        opts.agent.setSessionId(providerSessionId(next.id));
      } else {
        opts.agent.setSession(undefined);
        opts.runtime.session = undefined;
        opts.agent.setSessionId(ephemeralProviderSessionId());
      }
      model.clearConversation();
    } catch (error) {
      if (!finished) model.addError(errorMessage(error));
    } finally {
      clearing = false;
      model.busy = false;
      turnStartedAt = undefined;
      stopSpinner();
      if (!finished) {
        refreshContextLabel();
        safeRender();
      }
    }
  }

  async function runTurn(text: string, displayText = text): Promise<void> {
    if (setupBlocksTurn(setupRequired, opts.runtime.provider)) {
      safeRender();
      return;
    }
    model.pushItem({ kind: "user", text: displayText });
    approvalHost.resetTurn();
    model.busy = true;
    model.spinner = 0;
    model.scrollOffset = 0;
    model.activeTool = undefined;
    model.activeToolCount = 0;
    clearRetry();
    controller = new AbortController();
    turnStartedAt = Date.now();
    startSpinner();
    safeRender();

    const turnState: { assistant?: Extract<TuiItem, { kind: "assistant" }> } = {};
    try {
      for await (const event of opts.agent.run(text, controller.signal)) {
        if (finished) break;
        clearRetry();
        if (applyTurnEvent(model, event, turnState) === "immediate") safeRender();
        else scheduleRender();
      }
    } catch (error) {
      if (!finished) model.pushItem({ kind: "error", message: errorMessage(error) });
    } finally {
      questionHost.dispose();
      approvalHost.dispose();
      model.activeTool = undefined;
      model.activeToolCount = 0;
      clearRetry();
      model.busy = false;
      controller = undefined;
      turnStartedAt = undefined;
      stopSpinner();
      if (!finished) {
        refreshContextLabel();
        safeRender();
        maybeAutoCompact();
      }
    }
  }

  async function compactConversation(): Promise<{
    before: number;
    after: number;
    summarized: number;
    kept: number;
  }> {
    if (model.busy) throw new Error("cannot compact while a turn is running");
    model.busy = true;
    model.spinner = 0;
    turnStartedAt = Date.now();
    controller = new AbortController();
    startSpinner();
    safeRender();
    try {
      return await opts.agent.compact(controller.signal);
    } finally {
      controller = undefined;
      model.busy = false;
      turnStartedAt = undefined;
      stopSpinner();
      if (!finished) {
        refreshContextLabel();
        safeRender();
      }
    }
  }

  function maybeAutoCompact(): void {
    if (!opts.runtime.autoCompact || model.busy || sessionMenu || providerMenu) return;
    const limit = opts.runtime.getContextLimit?.(opts.runtime.provider, opts.runtime.model);
    if (
      !hasCompactableHistory(opts.agent.messages) ||
      !shouldAutoCompact(
        opts.agent.estimateContextTokens(),
        limit,
        opts.agent.messages.length,
        true,
      )
    ) {
      return;
    }
    void compactConversation()
      .then((result) => {
        if (finished) return;
        model.addNotice({
          title: "Auto-compact",
          lines: [
            `context neared ${formatContextUsage(result.before, limit)}; summarized ${plural(result.summarized, "message")}`,
            `context: ${formatContextUsage(result.after, limit)}`,
          ],
          footer: "older messages replaced by a summary; /compact runs manually",
          tone: "warn",
        });
      })
      .catch((error: unknown) => {
        if (!finished) model.addError(`auto-compact failed: ${errorMessage(error)}`);
      })
      .finally(() => {
        if (!finished) safeRender();
      });
  }

  function createSetupMenu(): ProviderMenu {
    return createSetupProviderMenu(
      opts.runtime.listProviders?.() ?? [],
      opts.runtime.provider,
      opts.setupProvider,
    );
  }

  function showProviderMenu(startInForm = false): void {
    providerMenu = startInForm
      ? new ProviderMenu("form")
      : setupRequired
        ? createSetupMenu()
        : createCurrentProviderMenu(
            opts.runtime.listProviders?.() ?? [],
            opts.runtime.provider,
          );
    model.scrollOffset = 0;
    safeRender();
  }

  function showSessionMenu(query?: string): void {
    if (setupRequired || model.busy) return;
    const menu = new SessionMenu({
      currentId: opts.runtime.session?.id,
      loading: true,
      cwd: opts.runtime.cwd,
      ...(query ? { query } : {}),
    });
    sessionMenu = menu;
    model.scrollOffset = 0;
    safeRender();
    void opts.runtime.store
      .list(50, opts.runtime.secrets)
      .then((sessions) => {
        if (sessionMenu === menu && !finished) {
          menu.setSessions(sessions);
          safeRender();
        }
      })
      .catch((error: unknown) => {
        if (sessionMenu === menu && !finished) {
          menu.setError(errorMessage(error));
          safeRender();
        }
      });
  }

  async function refreshSessionMenu(menu: SessionMenu): Promise<void> {
    try {
      menu.setSessions(await opts.runtime.store.list(50, opts.runtime.secrets));
    } catch (error) {
      menu.setError(errorMessage(error));
    }
    if (!finished) safeRender();
  }

  async function resumeSession(id: string): Promise<void> {
    if (model.busy) throw new Error("cannot resume while a turn is running");
    const loaded = await applySessionResume({
      id,
      secrets: opts.runtime.secrets,
      noSession: opts.runtime.noSession,
      store: opts.runtime.store,
      agent: opts.agent,
      runtime: opts.runtime,
    });
    model.loadConversation(loaded.messages);
    refreshContextLabel();
    sessionMenu = undefined;
    model.addNotice({
      title: "Session",
      lines: [
        `resumed ${id} (${plural(loaded.messages.length, "message")})`,
        ...(loaded.meta.name ? [`name: ${loaded.meta.name}`] : []),
        `conversation loaded; continuing with ${opts.runtime.provider}/${opts.runtime.model}`,
        ...(opts.runtime.noSession ? ["not saved (--no-session)"] : []),
      ],
      footer: "session metadata keeps its original provider/model",
      tone: "brand",
    });
    safeRender();
  }

  function showModelMenu(): void {
    if (setupRequired || !opts.runtime.provider) return;
    const menu = new ProviderMenu("picker", {
      currentModel: opts.runtime.model,
      providerName: opts.runtime.provider,
    });
    providerMenu = menu;
    model.scrollOffset = 0;
    const controller = new AbortController();
    modelFetchController = controller;
    fetchingModels = true;
    void fetchProviderModelsForMenu(
      menu,
      commandContext(),
      opts.runtime.provider,
      controller.signal,
    ).finally(() => {
      if (modelFetchController === controller) {
        modelFetchController = undefined;
        fetchingModels = false;
      }
      if (!finished) safeRender();
    });
    safeRender();
  }

  async function undoConversation(
    count?: number,
  ): Promise<{ restored: string[]; remaining: number; redoAvailable?: number }> {
    if (undoing) throw new Error("undo already in progress");
    if (clearing || model.busy) throw new Error("cannot undo while a turn or operation is running");
    const signal = undoGuard.begin();
    undoing = true;
    model.busy = true;
    turnStartedAt = Date.now();
    startSpinner();
    safeRender();
    try {
      const result = await opts.agent.undo(count, signal);
      return { ...result, redoAvailable: opts.agent.getRedoCount() };
    } finally {
      undoGuard.finish(signal);
      undoing = false;
      model.busy = false;
      turnStartedAt = undefined;
      stopSpinner();
      if (!finished) safeRender();
    }
  }

  async function redoConversation(
    count?: number,
  ): Promise<{ restored: string[]; remaining: number }> {
    if (undoing) throw new Error("redo already in progress");
    if (clearing || model.busy) throw new Error("cannot redo while a turn or operation is running");
    const signal = undoGuard.begin();
    undoing = true;
    model.busy = true;
    turnStartedAt = Date.now();
    startSpinner();
    safeRender();
    try {
      return await opts.agent.redo(count, signal);
    } finally {
      undoGuard.finish(signal);
      undoing = false;
      model.busy = false;
      turnStartedAt = undefined;
      stopSpinner();
      if (!finished) safeRender();
    }
  }

  function commandContext(): TuiCommandContext {
    return {
      agent: opts.agent,
      info: opts.info,
      runtime: opts.runtime,
      model,
      write: (data: string) => stdout.write(data),
      finish: (code: number) => finish(code),
      clearConversation,
      now: () => Date.now(),
      onUpdateProgress: () => safeRender(),
      openProviderMenu: showProviderMenu,
      openModelMenu: showModelMenu,
      openSessionMenu: showSessionMenu,
      undo: undoConversation,
      redo: redoConversation,
      commands: customCommandUi,
      compactConversation,
      onProviderChanged: (provider) => {
        if (provider.trim()) setupRequired = false;
        usagePoller?.sync();
      },
      ...(opts.usage
        ? {
            usage: {
              get snapshot() {
                return usageState.snapshot;
              },
              get error() {
                return usageState.error;
              },
              refresh: async () => {
                await usagePoller?.refreshNow();
              },
            },
          }
        : {}),
    };
  }

  function submit(text: string): void {
    let promptText = text;
    let displayText = text;
    if (text.startsWith("/")) {
      const custom = resolveCustomCommand(text, customCommands);
      if (custom) {
        if (!custom.prompt) {
          model.addError(`/${custom.command.name} expanded to an empty prompt`);
          safeRender();
          return;
        }
        promptText = custom.prompt;
        displayText = text.trim();
      } else {
        const command = runTuiCommand(text, commandContext());
        if (model.updating) startSpinner();
        void command
          .then(() => {
            if (!model.updating && !model.busy) stopSpinner();
            refreshContextLabel();
            safeRender();
          })
          .catch((error: unknown) => {
            if (!model.updating && !model.busy) stopSpinner();
            if (finished) return;
            model.addError(errorMessage(error));
            safeRender();
          });
        if (model.updating) safeRender();
        return;
      }
    }
    if (setupBlocksTurn(setupRequired, opts.runtime.provider)) {
      model.addError(setupBlockedMessage(setupRequired));
      safeRender();
      return;
    }
    void runTurn(promptText, displayText).catch((error: unknown) => {
      model.busy = false;
      controller = undefined;
      stopSpinner();
      if (!finished) {
        model.addError(errorMessage(error));
        safeRender();
      }
    });
  }

  function processKeys(keys: TuiKey[]): void {
    for (const key of keys) {
      if (finished) return;
      if (model.updating) {
        if (key.name === "ctrl-c") model.updateAbort?.abort();
        continue;
      }
      if (fetchingModels) {
        const cancel = modelFetchCancelAction(key.name);
        if (cancel) {
          modelFetchController?.abort();
          modelFetchController = undefined;
          fetchingModels = false;
          if (
            cancelClosesProviderMenu(
              providerMenu?.mode,
              providerMenu?.models.length ?? 0,
              cancel,
            )
          ) {
            providerMenu = undefined;
          } else {
            providerMenu?.cancelModelFetch();
          }
          safeRender();
        }
        continue;
      }
      if (undoGuard.handleKey(key.name, undoing) !== null) continue;
      if (switchingProvider || sessionBusy) continue;
      if (approvalHost.active) {
        const outcome = approvalHost.handleKey(key);
        if (outcome === "interrupted") {
          try {
            controller?.abort();
          } catch {
            // ignore abort errors
          }
        }
        safeRender();
        continue;
      }
      if (questionHost.active) {
        const result = questionHost.handleKey(key);
        if (result === "interrupted") {
          try {
            controller?.abort();
          } catch {
            // ignore abort errors
          }
        }
        continue;
      }
      if (sessionMenu) {
        const result = sessionMenu.handleKey(key);
        if (result?.action === "close") {
          sessionMenu = undefined;
          safeRender();
          continue;
        }
        if (result?.action === "resume") {
          sessionBusy = true;
          const menu = sessionMenu;
          void resumeSession(result.id)
            .catch((error: unknown) => {
              if (sessionMenu === menu) menu.setError(errorMessage(error));
            })
            .finally(() => {
              sessionBusy = false;
              if (!finished) safeRender();
            });
          safeRender();
          continue;
        }
        if (result?.action === "rename") {
          sessionBusy = true;
          const menu = sessionMenu;
          const id = result.id;
          const name = result.name;
          void opts.runtime.store
            .rename(id, name, opts.runtime.secrets)
            .then(async (saved) => {
              model.addNotice({
                title: "Sessions",
                lines: [`renamed ${id} to "${saved}"`],
                tone: "brand",
              });
              await refreshSessionMenu(menu);
            })
            .catch((error: unknown) => menu.setError(errorMessage(error)))
            .finally(() => {
              sessionBusy = false;
              if (!finished) safeRender();
            });
          safeRender();
          continue;
        }
        if (result?.action === "delete") {
          if (result.id === opts.runtime.session?.id) {
            sessionMenu.setError("cannot delete the active session");
            safeRender();
            continue;
          }
          sessionBusy = true;
          const menu = sessionMenu;
          const id = result.id;
          void opts.runtime.store
            .delete(id)
            .then(async () => {
              model.addNotice({
                title: "Sessions",
                lines: [`deleted session ${id}`],
                tone: "brand",
              });
              await refreshSessionMenu(menu);
            })
            .catch((error: unknown) => menu.setError(errorMessage(error)))
            .finally(() => {
              sessionBusy = false;
              if (!finished) safeRender();
            });
          safeRender();
          continue;
        }
        safeRender();
        continue;
      }
      if (providerMenu) {
        const result = providerMenu.handleKey(
          key,
          opts.runtime.listProviders?.() ?? [],
          opts.runtime.provider,
        );
        if (result?.action === "close") {
          providerMenu = undefined;
          safeRender();
          continue;
        }
        if (result?.action === "switch") {
          const name = result.name;
          const menu = providerMenu;
          switchingProvider = true;
          void switchProviderFromMenu(menu, commandContext(), name, result.model)
            .then((switched) => {
              if (switched && !finished) {
                setupRequired = false;
                providerMenu = undefined;
                refreshContextLabel();
              }
            })
            .catch((error: unknown) => {
              if (providerMenu === menu) menu.setError(errorMessage(error));
            })
            .finally(() => {
              switchingProvider = false;
              if (!finished) safeRender();
            });
          safeRender();
          continue;
        }
        if (result?.action === "connect") {
          const menu = providerMenu;
          if (!opts.runtime.setSessionKey || !opts.runtime.switchProvider) {
            menu.setError("connecting providers is not available");
            safeRender();
            continue;
          }
          switchingProvider = true;
          void connectProviderFromMenu(menu, commandContext(), {
            name: result.name,
            apiKeyEnv: result.apiKeyEnv,
            apiKey: result.apiKey,
            ...(result.model ? { model: result.model } : {}),
          })
            .then((status) => {
              if (status === "connected" && !finished) {
                setupRequired = false;
                providerMenu = undefined;
                refreshContextLabel();
              }
            })
            .catch((error: unknown) => {
              if (providerMenu === menu) menu.setError(errorMessage(error));
            })
            .finally(() => {
              switchingProvider = false;
              if (!finished) safeRender();
            });
          safeRender();
          continue;
        }
        if (result?.action === "refresh-models") {
          const menu = providerMenu;
          if (!opts.runtime.fetchProviderModels) {
            menu.setModelError("fetching models is not available");
            safeRender();
            continue;
          }
          const controller = new AbortController();
          modelFetchController = controller;
          fetchingModels = true;
          void fetchProviderModelsForMenu(
            menu,
            commandContext(),
            opts.runtime.provider,
            controller.signal,
            { refresh: true },
          ).finally(() => {
            if (modelFetchController === controller) {
              modelFetchController = undefined;
              fetchingModels = false;
            }
            if (!finished) safeRender();
          });
          safeRender();
          continue;
        }
        if (result?.action === "set-model") {
          providerMenu = undefined;
          const label = setTuiModel(
            { agent: opts.agent, runtime: opts.runtime, info: opts.info },
            result.model,
          );
          if (result.saveDefault) {
            try {
              if (!opts.runtime.setProviderDefaultModel) {
                throw new Error("saving a default model is not available");
              }
              opts.runtime.setProviderDefaultModel(opts.runtime.provider, result.model);
              model.addNotice({
                title: "Model",
                lines: [
                  `model set to ${label} for this run`,
                  `saved as default for ${opts.runtime.provider}`,
                ],
                footer: "saved in config.json (no secrets)",
                tone: "brand",
              });
            } catch (error) {
              model.addError(
                `model set to ${label}, but default was not saved: ${errorMessage(error)}`,
              );
            }
          } else {
            model.addNotice({
              title: "Model",
              lines: [`model set to ${label} for this run`],
              footer: "saved session metadata keeps its original model",
              tone: "brand",
            });
          }
          refreshContextLabel();
          safeRender();
          continue;
        }
        if (result?.action === "fetch-models") {
          const menu = providerMenu;
          if (!opts.runtime.fetchModels) {
            menu.setModelError("fetching models is not available");
            safeRender();
            continue;
          }
          const controller = new AbortController();
          modelFetchController = controller;
          fetchingModels = true;
          void fetchModelsFromMenu(menu, commandContext(), result.request, controller.signal).finally(
            () => {
              if (modelFetchController === controller) {
                modelFetchController = undefined;
                fetchingModels = false;
              }
              if (!finished) safeRender();
            },
          );
          safeRender();
          continue;
        }
        if (result?.action === "save") {
          try {
            if (!opts.runtime.addProvider) throw new Error("adding providers is not available");
            opts.runtime.addProvider(result.name, result.def);
            model.addNotice({
              title: "Providers",
              lines: [`added provider ${result.name}`],
              footer: "saved to providers.json · use /provider <name> [model] to switch",
              tone: "brand",
            });
            if (setupRequired && providerMenu) {
              providerMenu.mode = "list";
              providerMenu.error = undefined;
              providerMenu.selectProvider(
                result.name,
                opts.runtime.listProviders?.() ?? [],
                opts.runtime.provider,
              );
            } else {
              providerMenu = undefined;
            }
          } catch (error) {
            providerMenu?.setError(errorMessage(error));
          }
          safeRender();
          continue;
        }
        safeRender();
        continue;
      }
      if (
        setupRequired &&
        key.name === "enter" &&
        model.inputText().length === 0 &&
        !questionHost.active &&
        !providerMenu
      ) {
        showProviderMenu(false);
        continue;
      }
      const shortcut = applyTuiShortcut(model, key);
      if (shortcut) {
        void runTuiCommand(shortcut, commandContext());
        safeRender();
        continue;
      }
      const action = model.handleKey(key, lastFrame?.transcriptHeight ?? 10);
      if (action?.action === "exit") {
        finish(0);
        return;
      }
      if (action?.action === "interrupt") {
        try {
          controller?.abort();
        } catch {
          // ignore abort errors
        }
        safeRender();
        continue;
      }
      if (action?.action === "toggle-mode") {
        toggleTuiMode({
          agent: opts.agent,
          info: opts.info,
          model,
          brainEnabled: opts.runtime.brain !== undefined,
        });
        safeRender();
        continue;
      }
      if (action?.action === "complete") {
        const completed = completeCommand(model.inputText(), customCommandUi);
        if (completed !== null && completed !== model.inputText()) model.setInput(completed);
        safeRender();
        continue;
      }
      if (action?.action === "submit") {
        submit(action.text);
        continue;
      }
      safeRender();
    }
  }

  function onData(chunk: Buffer | string): void {
    if (finished) return;
    try {
      const data = typeof chunk === "string" ? chunk : decoder.write(chunk);
      const keys = parser.feed(data);
      if (escTimer) {
        clearTimeout(escTimer);
        escTimer = undefined;
      }
      processKeys(keys);
      if (finished) return;
      if (parser.hasPendingEscape()) {
        escTimer = setTimeout(() => {
          escTimer = undefined;
          if (finished) return;
          try {
            processKeys(parser.flush());
          } catch {
            finish(1);
          }
        }, 30);
      }
    } catch {
      finish(1);
    }
  }

  function onEnd(): void {
    finish(0);
  }

  function onResize(): void {
    try {
      cols = stdout.columns ?? cols;
      rows = stdout.rows ?? rows;
      safeRender();
    } catch {
      finish(1);
    }
  }

  function onSigint(): void {
    finish(130);
  }

  function onSigterm(): void {
    finish(143);
  }

  function onSighup(): void {
    finish(129);
  }

  try {
    opts.agent.setOnRetry(showRetry);
    opts.agent.setAskUser(askUser);
    opts.agent.setToolApprover(approveTool);
    refreshContextLabel();
    process.on("exit", writeRestore);
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    process.on("SIGHUP", onSighup);
    if (typeof stdin.setRawMode === "function") {
      wasRaw = Boolean(stdin.isRaw);
      stdin.setRawMode(true);
    }
    stdin.resume();
    try {
      stdout.write("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[?25l");
    } catch {
      finish(1);
      return await exitPromise;
    }
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdout.on("resize", onResize);
    safeRender();
    if (!finished) usagePoller?.start();
    return await exitPromise;
  } finally {
    if (!finished) {
      finished = true;
      try {
        cleanup();
      } catch {
        // ignore cleanup errors while unwinding
      }
    }
  }
}
