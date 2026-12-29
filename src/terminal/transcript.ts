import type { Usage } from "../types.ts";
import { formatDuration, formatTokens, plural, sanitizeTerminalText } from "../util/format.ts";
import type { Style } from "./style.ts";

export interface LineState {
  inCode: boolean;
  lastBlank: boolean;
  /** Current fenced code block language (lowercase), when present. */
  codeLang?: string;
  /** Whether a diff hunk header has been seen in the current fence. */
  diffHunkSeen?: boolean;
}

export function createLineState(): LineState {
  return { inCode: false, lastBlank: true };
}

interface InlineContext {
  bold?: boolean;
  underline?: boolean;
  tone?: (text: string) => string;
}

function applyInline(text: string, style: Style, ctx: InlineContext): string {
  if (!text) return "";
  let out = text;
  if (ctx.tone) out = ctx.tone(out);
  if (ctx.underline) out = style.underline(out);
  if (ctx.bold) out = style.bold(out);
  return out;
}

function skipCodeSpan(text: string, index: number): number {
  let ticks = 1;
  while (text[index + ticks] === "`") ticks++;
  const marker = "`".repeat(ticks);
  const close = text.indexOf(marker, index + ticks);
  return close < 0 ? index + ticks : close + ticks;
}

function dunderOpenAllowed(text: string, index: number): boolean {
  const before = text[index - 1] ?? "";
  return before === "" || !/[A-Za-z0-9_./\\]/.test(before);
}

function dunderCloseAllowed(text: string, afterIndex: number): boolean {
  const next = text[afterIndex] ?? "";
  if (next === "") return true;
  if (/[A-Za-z0-9_/\\]/.test(next)) return false;
  if (next === ".") {
    const after = text[afterIndex + 1] ?? "";
    if (/[A-Za-z0-9_]/.test(after)) return false;
  }
  return true;
}

interface ParseBudget {
  remaining: number;
}

function spend(budget: ParseBudget, amount = 1): boolean {
  budget.remaining -= amount;
  return budget.remaining > 0;
}

function findBoldClose(text: string, from: number, marker: string, budget: ParseBudget): number {
  let i = from;
  while (i < text.length) {
    if (!spend(budget)) return -1;
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      const next = skipCodeSpan(text, i);
      spend(budget, Math.max(1, next - i));
      i = next;
      continue;
    }
    if (text.startsWith(marker, i)) {
      if (marker === "__" && !dunderCloseAllowed(text, i + 2)) {
        i++;
        continue;
      }
      return i;
    }
    i++;
  }
  return -1;
}

function parseInline(
  text: string,
  style: Style,
  ctx: InlineContext,
  depth = 0,
  budget: ParseBudget = { remaining: Math.max(1024, text.length * 12) },
): string {
  if (depth > 6) return applyInline(text, style, ctx);
  let out = "";
  let plain = "";
  let i = 0;
  let noBracketAfter = -1;
  let noParenAfter = -1;

  const flush = () => {
    if (plain) {
      out += applyInline(plain, style, ctx);
      plain = "";
    }
  };

  while (i < text.length) {
    if (!spend(budget)) {
      plain += text.slice(i);
      break;
    }
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";

    if (ch === "\\" && /[`*_\[\]()\\]/.test(next)) {
      plain += next;
      i += 2;
      continue;
    }

    if (ch === "`") {
      const end = skipCodeSpan(text, i);
      spend(budget, Math.max(1, end - i));
      let ticks = 1;
      while (text[i + ticks] === "`") ticks++;
      if (end > i + ticks && text.slice(end - ticks, end) === "`".repeat(ticks)) {
        flush();
        const code = text.slice(i + ticks, end - ticks);
        let styled = style.warn(code);
        if (ctx.underline) styled = style.underline(styled);
        if (ctx.bold) styled = style.bold(styled);
        out += styled;
        i = end;
        continue;
      }
      plain += "`".repeat(ticks);
      i += ticks;
      continue;
    }

    if ((ch === "*" || ch === "_") && next === ch) {
      const marker = ch + ch;
      if (marker === "__" && !dunderOpenAllowed(text, i)) {
        plain += marker;
        i += 2;
        continue;
      }
      const close = findBoldClose(text, i + 2, marker, budget);
      if (close > i + 2) {
        flush();
        out += parseInline(text.slice(i + 2, close), style, { ...ctx, bold: true }, depth + 1, budget);
        i = close + 2;
        continue;
      }
      plain += marker;
      i += 2;
      continue;
    }

    if (ch === "[") {
      let labelEnd = -1;
      if (noBracketAfter === -1 || i < noBracketAfter) {
        let j = i + 1;
        while (j < text.length) {
          if (!spend(budget)) break;
          if (text[j] === "\\") {
            j += 2;
            continue;
          }
          if (text[j] === "`") {
            const next = skipCodeSpan(text, j);
            spend(budget, Math.max(1, next - j));
            j = next;
            continue;
          }
          if (text[j] === "]") {
            labelEnd = j;
            break;
          }
          j++;
        }
        if (labelEnd < 0) noBracketAfter = i;
      }
      if (labelEnd > i && text[labelEnd + 1] === "(") {
        let urlEnd = -1;
        const urlStart = labelEnd + 2;
        if (noParenAfter === -1 || urlStart < noParenAfter) {
          let parens = 1;
          let k = urlStart;
          while (k < text.length) {
            if (!spend(budget)) break;
            const c = text[k] ?? "";
            if (c === "\\") {
              k += 2;
              continue;
            }
            if (c === "(") parens++;
            else if (c === ")") {
              parens--;
              if (parens === 0) {
                urlEnd = k;
                break;
              }
            }
            k++;
          }
          if (urlEnd < 0) noParenAfter = urlStart;
        }
        if (urlEnd > urlStart) {
          flush();
          const label = text.slice(i + 1, labelEnd);
          const url = text.slice(labelEnd + 2, urlEnd);
          if (label === "" || label === url) {
            out += applyInline(url, style, { ...ctx, underline: true, tone: style.accent });
          } else {
            out += parseInline(
              label,
              style,
              { ...ctx, underline: true, tone: style.accent },
              depth + 1,
              budget,
            );
            out += " " + applyInline(`(${url})`, style, { ...ctx, underline: false, tone: style.muted });
          }
          i = urlEnd + 1;
          continue;
        }
      }
    }

    plain += ch;
    i++;
  }
  flush();
  return out;
}

/** Inline markdown for a single complete line: code spans, links, bold. */
export function renderInline(input: string, style: Style): string {
  const text = sanitizeTerminalText(input);
  return parseInline(text, style, {});
}

export function isFenceLine(line: string): boolean {
  return /^\s*```(\S*)\s*$/.test(line);
}

/**
 * Formats one line of assistant markdown for normal terminal scrollback.
 * Styling is optional (NO_COLOR/pipe output still strips markdown syntax).
 * Returns null when a line should be skipped (fence markers, extra blank lines).
 */
export function formatMarkdownLine(input: string, style: Style, state: LineState): string | null {
  const line = sanitizeTerminalText(input);
  if (isFenceLine(line)) {
    const lang = line.match(/^\s*```(\S*)\s*$/)?.[1]?.toLowerCase();
    state.inCode = !state.inCode;
    state.codeLang = state.inCode ? lang || undefined : undefined;
    state.diffHunkSeen = false;
    state.lastBlank = false;
    return null;
  }

  if (state.inCode) {
    if (line.trim() === "") return null;
    state.lastBlank = false;
    const raw = line.replace(/\s+$/, "");
    const code = `  ${raw}`;
    if (style.enabled && state.codeLang === "diff") {
      if (
        raw.startsWith("diff --git ") ||
        raw.startsWith("diff --cc ") ||
        raw.startsWith("diff --combined ") ||
        raw.startsWith("Index: ")
      ) {
        state.diffHunkSeen = false;
        return `  ${style.bold(raw)}`;
      }
      if (raw.startsWith("@@")) {
        state.diffHunkSeen = true;
        return `  ${style.accent(raw)}`;
      }
      if (!state.diffHunkSeen && (raw.startsWith("+++") || raw.startsWith("---"))) {
        return `  ${style.bold(style.accent(raw))}`;
      }
      if (raw.startsWith("+")) return `  ${style.ok(raw)}`;
      if (raw.startsWith("-")) return `  ${style.err(raw)}`;
      return `  ${style.muted(raw)}`;
    }
    return code;
  }

  if (line.trim() === "") {
    if (state.lastBlank) return null;
    state.lastBlank = true;
    return "";
  }
  state.lastBlank = false;

  const heading = line.match(/^(\s*)(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/);
  if (heading) {
    const indent = heading[1] ?? "";
    const level = (heading[2] ?? "#").length;
    const text = renderInline(heading[3] ?? "", style);
    if (level === 1) return indent + style.bold(style.underline(text));
    if (level <= 3) return indent + style.bold(text);
    return indent + style.dim(style.bold(text));
  }

  if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
    return style.dim("---");
  }

  const quote = line.match(/^(\s*)>\s?(.*)$/);
  if (quote) {
    return `${quote[1] ?? ""}${style.dim("> ")}${style.dim(renderInline(quote[2] ?? "", style))}`;
  }

  const list = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
  if (list) {
    return `${list[1] ?? ""}${style.dim(list[2] ?? "-")} ${renderInline(list[3] ?? "", style)}`;
  }

  return renderInline(line, style);
}

/** Streams assistant markdown chunks into line-styled terminal output. */
export class StreamRenderer {
  private buffer = "";
  private state = createLineState();
  private wroteAny = false;
  private readonly write: (s: string) => void;

  constructor(
    private readonly style: Style,
    write: (s: string) => void = (s) => process.stdout.write(s),
  ) {
    this.write = write;
  }

  push(chunk: string): void {
    if (!chunk) return;
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.emitLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  /** Flushes an unterminated final line (if any). */
  finish(): void {
    if (this.buffer.length > 0) {
      this.emitLine(this.buffer);
      this.buffer = "";
    }
    this.wroteAny = false;
  }

  didWrite(): boolean {
    return this.wroteAny;
  }

  private emitLine(line: string): void {
    const rendered = formatMarkdownLine(line, this.style, this.state);
    if (rendered === null) return;
    this.write(rendered + "\n");
    this.wroteAny = true;
  }
}

export interface ToolDisplay {
  name: string;
  target: string;
  detail?: string;
  ok: boolean;
  durationMs: number;
}

export function formatToolLine(tool: ToolDisplay, style: Style): string {
  const name = sanitizeTerminalText(tool.name).padEnd(5, " ");
  const target = sanitizeTerminalText(tool.target);
  const detail = tool.detail ? sanitizeTerminalText(tool.detail) : undefined;
  let line = `  ${style.brand(name)}  ${target}`;
  if (detail) line += `  ${style.muted(detail)}`;
  if (!tool.ok) {
    line += `  ${style.err("failed")}`;
  } else if (tool.name === "bash") {
    line += `  ${style.ok("ok")}`;
  }
  if (tool.name === "bash" || !tool.ok || tool.durationMs >= 1000) {
    line += `  ${style.muted(formatDuration(tool.durationMs))}`;
  }
  return line;
}

export interface Receipt {
  durationMs: number;
  tools: number;
  usage: Usage;
}

export function formatReceipt(receipt: Receipt, style: Style): string {
  const parts = [style.ok("ok"), style.muted(formatDuration(receipt.durationMs))];
  if (receipt.tools > 0) parts.push(style.muted(plural(receipt.tools, "tool")));
  const input = receipt.usage.inputTokens ?? 0;
  const output = receipt.usage.outputTokens ?? 0;
  if (input > 0 || output > 0) {
    parts.push(style.muted(`${formatTokens(input)} in / ${formatTokens(output)} out`));
  }
  return `  ${parts.join("  ")}`;
}

export interface BannerInfo {
  version: string;
  model: string;
  mode: string;
  cwd: string;
}

export function formatBanner(info: BannerInfo, style: Style): string {
  const clean = (value: string) => sanitizeTerminalText(value);
  const mark = `${style.bold(style.accent(">"))}${style.bold(style.ok("_"))}`;
  return [
    `  ${mark}  ${style.bold(style.brand("kern"))} ${style.muted(clean(info.version))}`,
    `      ${style.muted("terminal coding harness")}`,
    "",
    `      ${style.muted("model")}  ${clean(info.model)}`,
    `      ${style.muted("mode")}   ${clean(info.mode)}`,
    `      ${style.muted("cwd")}    ${style.muted(clean(info.cwd))}`,
  ].join("\n");
}

export function formatReplHint(style: Style): string {
  const key = (value: string) => style.bold(style.accent(value));
  return [
    `  ${key("enter")} ${style.muted("send")}`,
    `${key("/help")} ${style.muted("commands")}`,
    `${key("ctrl+c")} ${style.muted("interrupt")}`,
  ].join("  |  ");
}

export function formatPrompt(style: Style, continuation = false): string {
  return continuation ? style.muted("... ") : `${style.bold(style.accent(">"))} `;
}

export function formatReplHelp(
  style: Style,
  customCommands: ReadonlyArray<{ name: string; description: string }> = [],
): string {
  const row = (command: string, label: string) =>
    `  ${style.bold(style.accent(command.padEnd(8, " ")))} ${style.muted(label)}`;
  const lines = [
    style.bold(style.brand("Commands:")),
    row("/help", "show this help"),
    row("/mode", "show or set mode: auto, plan or ask"),
    row("/fallback", "show or set fallback provider/model for this run"),
    row("/status", "show mode, model, session, context, checkpoints/fallback"),
    row("/diff", "show files changed by write/edit this session"),
    row("/export", "export the transcript as markdown inside the workspace"),
    row("/undo", "restore files from checkpoints before write/edit"),
    row("/redo", "reapply undone write/edit checkpoints"),
    row("/brain", "search Second Brain or show status"),
    row("/compact", "summarize older messages to free context"),
    row("/update", "update kern or toggle auto-update on/off"),
    row("/clear", "clear the conversation and start a new session"),
  ];
  for (const command of customCommands.slice(0, 20)) {
    lines.push(row(`/${command.name}`, command.description));
  }
  if (customCommands.length > 20) {
    lines.push(style.muted(`  ... and ${customCommands.length - 20} more custom commands`));
  }
  lines.push(row("/exit", "quit (also /quit)"));
  lines.push(style.muted("End a line with \\ to continue on the next line."));
  return lines.join("\n") + "\n";
}

export function formatError(message: string, style: Style): string {
  return `${style.bold(style.err("error:"))} ${sanitizeTerminalText(message)}`;
}
