import { StringDecoder } from "node:string_decoder";
import type { Agent } from "../agent/loop.ts";
import { ephemeralProviderSessionId, providerSessionId, type SessionWriter } from "../session.ts";
import { errorMessage, sanitizeTerminalText } from "../util/format.ts";
import { displayWidth, graphemes, tailToWidth, truncateToWidth, wrapAnsiLine } from "./ansi.ts";
import type { ReplRuntime } from "./repl.ts";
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

export interface TuiHeaderInfo {
  version: string;
  model: string;
  mode: string;
  cwd: string;
}

export type TuiNoticeTone = "brand" | "warn" | "err";

export type TuiItem =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "tool"; display: ToolDisplay }
  | { kind: "receipt"; receipt: Receipt }
  | { kind: "error"; message: string }
  | { kind: "notice"; title: string; lines: string[]; footer?: string; tone?: TuiNoticeTone };

export interface TuiKey {
  name: string;
  text?: string;
}

export type TuiAction = { action: "submit"; text: string } | { action: "interrupt" } | { action: "exit" } | null;

const KEY_SEQUENCES: ReadonlyArray<readonly [string, string]> = [
  ["\x1b[200~", "paste-start"],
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
  "\n": "enter",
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
  welcome = true;
  inputChars: string[] = [];
  cursor = 0;
  history: string[] = [];
  historyIndex = -1;
  historyDraft = "";
  scrollOffset = 0;
  busy = false;
  spinner = 0;
  hintArmed = false;

  inputText(): string {
    return this.inputChars.join("");
  }

  setInput(text: string): void {
    const clean = sanitizeTerminalText(text).replace(/[\r\n\t]+/g, " ");
    this.inputChars = graphemes(clean).slice(0, MAX_INPUT_GRAPHEMES);
    this.cursor = this.inputChars.length;
  }

  insert(text: string): void {
    const clean = sanitizeTerminalText(text).replace(/[\r\n\t]+/g, " ");
    if (!clean) return;
    const room = MAX_INPUT_GRAPHEMES - this.inputChars.length;
    if (room <= 0) return;
    const chars = graphemes(clean).slice(0, room);
    this.inputChars = this.inputChars
      .slice(0, this.cursor)
      .concat(chars, this.inputChars.slice(this.cursor));
    this.cursor += chars.length;
    this.historyIndex = -1;
    this.historyDraft = "";
  }

  backspace(): void {
    if (this.cursor <= 0) return;
    this.inputChars.splice(this.cursor - 1, 1);
    this.cursor--;
  }

  deleteForward(): void {
    if (this.cursor >= this.inputChars.length) return;
    this.inputChars.splice(this.cursor, 1);
  }

  moveLeft(): void {
    this.cursor = Math.max(0, this.cursor - 1);
  }

  moveRight(): void {
    this.cursor = Math.min(this.inputChars.length, this.cursor + 1);
  }

  clearBeforeCursor(): void {
    this.inputChars.splice(0, this.cursor);
    this.cursor = 0;
  }

  clearAfterCursor(): void {
    this.inputChars.splice(this.cursor);
  }

  deleteWord(): void {
    let start = this.cursor;
    while (start > 0 && this.inputChars[start - 1] === " ") start--;
    while (start > 0 && this.inputChars[start - 1] !== " ") start--;
    this.inputChars.splice(start, this.cursor - start);
    this.cursor = start;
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
    this.welcome = false;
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
    if (this.welcome) {
      this.welcome = false;
      return true;
    }
    for (let i = this.items.length - 1; i >= 0; i--) {
      if (this.items[i]?.kind === "notice") {
        this.items.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  clearConversation(): void {
    this.items = [];
    this.welcome = true;
    this.scrollOffset = 0;
    this.hintArmed = false;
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

    if (key.name === "enter") {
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
        this.cursor = 0;
        break;
      case "end":
        this.cursor = this.inputChars.length;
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

export interface TuiFrameOptions {
  width: number;
  height: number;
  style: Style;
  info: TuiHeaderInfo;
  items: TuiItem[];
  welcome: boolean;
  inputText: string;
  inputCursor: number;
  busy: boolean;
  spinner: number;
  scrollOffset: number;
  hintArmed: boolean;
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
const LOGO_WIDTH = 8;
const SPINNER = ["-", "\\", "|", "/"];
const INPUT_PLACEHOLDER = "Ask Kern to build, fix or explain...";

function renderNotice(notice: Extract<TuiItem, { kind: "notice" }>, cols: number, style: Style): string[] {
  const tone = notice.tone ?? "brand";
  const toneStyle = tone === "warn" ? style.warn : tone === "err" ? style.err : style.brand;
  const bar = toneStyle("│");
  const contentWidth = Math.max(1, cols - MARGIN * 2 - 2);
  const prefix = " ".repeat(MARGIN) + bar + " ";
  const lines: string[] = [];
  const pushWrapped = (content: string) => {
    for (const line of wrapAnsiLine(content, contentWidth)) lines.push(prefix + line);
  };
  pushWrapped(style.bold(sanitizeTerminalText(notice.title)));
  for (const line of notice.lines) pushWrapped(sanitizeTerminalText(line));
  if (notice.footer) pushWrapped(style.muted(sanitizeTerminalText(notice.footer)));
  return lines;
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
    case "tool":
      push(formatToolLine(item.display, style));
      break;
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
  welcome?: { key: string; lines: string[] };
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

  if (opts.welcome) {
    const key = `${cols}|${styleKey(opts.style)}|welcome|${opts.info.version}`;
    if (cache?.welcome?.key === key) {
      lines.push(...cache.welcome.lines);
    } else {
      const welcome: Extract<TuiItem, { kind: "notice" }> = {
        kind: "notice",
        title: `kern ${opts.info.version}`,
        lines: ["A small, clean coding harness for the terminal."],
        footer: "esc to dismiss · /help for commands",
        tone: "warn",
      };
      const rendered = renderNotice(welcome, cols, opts.style);
      if (cache) cache.welcome = { key, lines: rendered };
      lines.push(...rendered);
    }
    prevKind = "notice";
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

  const bottomRows = 4;
  const ruleTopRow = rows - bottomRows;
  const headerRows = Math.min(6, Math.max(0, ruleTopRow - 1));
  const transcriptHeight = Math.max(0, ruleTopRow - headerRows);

  // Header: block mark + brand/tagline/model/mode/cwd.
  const infoWidth = Math.max(0, cols - MARGIN * 2 - LOGO_WIDTH - 2);
  const cleaner = (value: string) => sanitizeTerminalText(value).replace(/\s*\n\s*/g, " ");
  const block = style.bold(style.brand("██"));
  const logo = [
    block + "      ",
    `  ${block}    `,
    `    ${block}  `,
    `  ${block}    `,
    `${block}  ${style.bold(style.ok("████"))}`,
  ];
  const versionLine =
    infoWidth >= 5
      ? `${style.bold(style.brand("kern"))} ${style.muted(truncateToWidth(cleaner(opts.info.version), infoWidth - 5))}`
      : "";
  const taglineLine = infoWidth > 0 ? style.muted(truncateToWidth("terminal coding harness", infoWidth)) : "";
  const modelLine = infoWidth > 0 ? style.muted(truncateToWidth(cleaner(opts.info.model), infoWidth)) : "";
  let modeLine = "";
  if (infoWidth > 0) {
    const mode = truncateToWidth(cleaner(opts.info.mode), infoWidth);
    const sep = " · ";
    const restWidth = infoWidth - displayWidth(mode) - displayWidth(sep);
    if (restWidth >= 1) {
      const path = tailToWidth(cleaner(opts.info.cwd), restWidth);
      modeLine = `${style.warn(mode)}${style.muted(sep)}${style.muted(path)}`;
    } else {
      modeLine = style.warn(mode);
    }
  }
  const infoLines = [versionLine, taglineLine, modelLine, modeLine];
  const header: string[] = [];
  for (let i = 0; i < 5; i++) {
    const logoLine = `${margin}${logo[i] ?? ""}`;
    const info = infoLines[i];
    header.push(info ? `${logoLine}  ${info}` : logoLine);
  }
  header.push("");
  for (let i = 0; i < headerRows; i++) lines[i] = header[i] ?? "";

  // Transcript viewport.
  const allLines = buildTranscriptLines(opts, cols, cache);
  const maxOffset = Math.max(0, allLines.length - transcriptHeight);
  const offset = Math.min(Math.max(0, opts.scrollOffset), maxOffset);
  const start = Math.max(0, allLines.length - transcriptHeight - offset);
  const slice = allLines.slice(start, start + transcriptHeight);
  for (let i = 0; i < transcriptHeight; i++) {
    const sourceRow = headerRows + i;
    if (sourceRow < ruleTopRow) lines[sourceRow] = slice[i] ?? "";
  }

  // Bottom input box and footer.
  const rule = style.border("─".repeat(cols));
  lines[ruleTopRow] = rule;
  lines[ruleTopRow + 2] = rule;

  let inputLine: string;
  let cursorRow = ruleTopRow + 1;
  let cursorCol = MARGIN + 2;
  let cursorVisible = false;
  const avail = Math.max(1, cols - MARGIN * 2 - 2);
  if (opts.busy) {
    inputLine = `${margin}${style.bold(style.accent(">"))} ${style.muted(truncateToWidth("working...", avail))}`;
  } else if (opts.inputText.length === 0) {
    inputLine = `${margin}${style.bold(style.accent(">"))} ${style.muted(truncateToWidth(INPUT_PLACEHOLDER, avail))}`;
    cursorRow = ruleTopRow + 1;
    cursorCol = MARGIN + 2;
    cursorVisible = true;
  } else {
    const chars = graphemes(opts.inputText);
    const cursor = Math.min(Math.max(0, opts.inputCursor), chars.length);
    const window = fitInputWindow(chars, cursor, avail);
    inputLine = `${margin}${style.bold(style.accent(">"))} ${window.text}`;
    cursorRow = ruleTopRow + 1;
    cursorCol = MARGIN + 2 + window.cursorWidth;
    cursorVisible = true;
  }
  lines[ruleTopRow + 1] = inputLine;

  // Footer left/right.
  const rightAllowed = Math.max(0, cols - MARGIN * 2);
  const modeText = cleaner(opts.info.mode);
  const modeFit = truncateToWidth(modeText, rightAllowed);
  const sep = " · ";
  const modelAllowed = rightAllowed - displayWidth(modeFit) - displayWidth(sep);
  const modelFit = modelAllowed > 0 ? truncateToWidth(cleaner(opts.info.model), modelAllowed) : "";
  const rightStyled = modelFit
    ? `${style.warn(modeFit)}${style.muted(sep)}${style.muted(modelFit)}`
    : style.warn(modeFit);
  const rightWidth = displayWidth(modeFit) + (modelFit ? displayWidth(sep) + displayWidth(modelFit) : 0);

  let leftPlain: string;
  let leftStyled: string;
  if (opts.busy) {
    const frame = SPINNER[opts.spinner % SPINNER.length] ?? "-";
    leftPlain = `${frame} working... · ctrl+c interrupt`;
    leftStyled = `${style.accent(frame)} ${style.muted("working... · ctrl+c interrupt")}`;
  } else if (opts.hintArmed) {
    leftPlain = "Press Ctrl-C again to exit";
    leftStyled = style.warn(leftPlain);
  } else if (offset > 0) {
    const label = `scrolled ${offset} ${offset === 1 ? "line" : "lines"} · PgDn bottom`;
    leftPlain = `^ ${label}`;
    leftStyled = `${style.accent("^")} ${style.muted(label)}`;
  } else {
    leftPlain = "? /help for commands";
    leftStyled = `${style.bold(style.accent("?"))} ${style.muted("/help for commands")}`;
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
  lines[ruleTopRow + 3] = `${margin}${leftStyled}${" ".repeat(gap)}${rightStyled}`;

  return {
    lines,
    cursorRow,
    cursorCol,
    cursorVisible,
    transcriptHeight,
    scrollOffset: offset,
  };
}

export interface TuiOptions {
  agent: Agent;
  style: Style;
  info: TuiHeaderInfo;
  runtime: ReplRuntime;
  notes?: string[];
}

function helpNotice(): Omit<Extract<TuiItem, { kind: "notice" }>, "kind"> {
  return {
    title: "Commands",
    lines: [
      "/help    show this panel",
      "/clear   clear the conversation and start a new session",
      "/exit    quit (also /quit)",
      "enter    send prompt · up/down history",
      "pgup/pgdn or mouse wheel scroll transcript",
      "ctrl+c   interrupt a turn; press twice on an empty prompt to quit",
    ],
    footer: "esc to dismiss",
    tone: "brand",
  };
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

export async function runTui(opts: TuiOptions): Promise<number> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  let cols = stdout.columns ?? 80;
  let rows = stdout.rows ?? 24;
  const model = new TuiModel();
  for (const note of opts.notes ?? []) {
    model.addNotice({ title: "Session", lines: [note], tone: "brand" });
  }

  const parser = new TuiInputParser();
  const decoder = new StringDecoder("utf8");
  const renderCache = createTuiRenderCache();
  let controller: AbortController | undefined;
  let spinnerTimer: ReturnType<typeof setInterval> | undefined;
  let escTimer: ReturnType<typeof setTimeout> | undefined;
  let renderTimer: ReturnType<typeof setTimeout> | undefined;
  let lastFrame: TuiFrame | undefined;
  let finished = false;
  let restored = false;
  let clearing = false;
  let wasRaw = false;
  let resolveExit: ((code: number) => void) | undefined;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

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
    const frame = renderTuiFrame(
      {
        width: cols,
        height: rows,
        style: opts.style,
        info: opts.info,
        items: model.items,
        welcome: model.welcome,
        inputText: model.inputText(),
        inputCursor: model.cursor,
        busy: model.busy,
        spinner: model.spinner,
        scrollOffset: model.scrollOffset,
        hintArmed: model.hintArmed,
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

  function stopSpinner(): void {
    if (spinnerTimer) clearInterval(spinnerTimer);
    spinnerTimer = undefined;
  }

  function startSpinner(): void {
    stopSpinner();
    spinnerTimer = setInterval(() => {
      if (finished) return;
      if (model.busy) {
        model.spinner++;
        safeRender();
      }
    }, 90);
  }

  function cleanup(): void {
    stopSpinner();
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = undefined;
    }
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = undefined;
    }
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
    clearing = true;
    model.busy = true;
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
        opts.agent.setSessionId(ephemeralProviderSessionId());
      }
      model.clearConversation();
    } catch (error) {
      if (!finished) model.addError(errorMessage(error));
    } finally {
      clearing = false;
      model.busy = false;
      if (!finished) safeRender();
    }
  }

  async function runTurn(text: string): Promise<void> {
    model.welcome = false;
    model.pushItem({ kind: "user", text });
    model.busy = true;
    model.spinner = 0;
    model.scrollOffset = 0;
    controller = new AbortController();
    startSpinner();
    safeRender();

    let assistant: Extract<TuiItem, { kind: "assistant" }> | undefined;
    try {
      for await (const event of opts.agent.run(text, controller.signal)) {
        if (finished) break;
        if (event.type === "text") {
          if (!assistant) {
            assistant = model.pushItem({ kind: "assistant", text: "" }) as Extract<TuiItem, { kind: "assistant" }>;
          }
          assistant.text += event.text;
          scheduleRender();
        } else if (event.type === "tool") {
          assistant = undefined;
          model.pushItem({ kind: "tool", display: event.display });
          scheduleRender();
        } else if (event.type === "turn_end") {
          assistant = undefined;
          model.pushItem({
            kind: "receipt",
            receipt: { durationMs: event.durationMs, tools: event.tools, usage: event.usage },
          });
          scheduleRender();
        } else if (event.type === "error") {
          assistant = undefined;
          model.pushItem({ kind: "error", message: event.message });
          scheduleRender();
        }
      }
    } catch (error) {
      if (!finished) model.pushItem({ kind: "error", message: errorMessage(error) });
    } finally {
      model.busy = false;
      controller = undefined;
      stopSpinner();
      if (!finished) safeRender();
    }
  }

  function submit(text: string): void {
    if (text === "/exit" || text === "/quit") {
      finish(0);
      return;
    }
    if (text === "/help") {
      model.addNotice(helpNotice());
      safeRender();
      return;
    }
    if (text === "/clear") {
      void clearConversation();
      return;
    }
    if (text.startsWith("/")) {
      model.addError(`unknown command: ${text.split(/\s/)[0] ?? text} (try /help)`);
      safeRender();
      return;
    }
    void runTurn(text).catch((error: unknown) => {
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
