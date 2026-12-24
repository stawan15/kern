import type { Usage } from "../types.ts";
import { formatDuration, formatTokens, plural, sanitizeTerminalText } from "../util/format.ts";
import type { Style } from "./style.ts";

export interface LineState {
  inCode: boolean;
  lastBlank: boolean;
}

export function createLineState(): LineState {
  return { inCode: false, lastBlank: true };
}

/** Inline markdown for a single complete line: code spans, links, bold. */
export function renderInline(input: string, style: Style): string {
  const text = sanitizeTerminalText(input);
  const parts = text.split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) {
        return style.warn(part.slice(1, -1));
      }
      let out = part.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label: string, url: string) => {
        if (label === url || label === "") return style.underline(style.accent(url));
        return `${style.underline(style.accent(label))} (${style.muted(url)})`;
      });
      out = out.replace(/\*\*([^*]+)\*\*/g, (_match, bold: string) => style.bold(bold));
      return out;
    })
    .join("");
}

/**
 * Formats one line of assistant markdown for normal terminal scrollback.
 * Styling is optional (NO_COLOR/pipe output still strips markdown syntax).
 * Returns null when a line should be skipped (fence markers, extra blank lines).
 */
export function formatMarkdownLine(input: string, style: Style, state: LineState): string | null {
  const line = sanitizeTerminalText(input);
  const fence = line.match(/^\s*```(\S*)\s*$/);
  if (fence) {
    state.inCode = !state.inCode;
    state.lastBlank = false;
    return null;
  }

  if (state.inCode) {
    if (line.trim() === "") return null;
    state.lastBlank = false;
    return `  ${line.replace(/\s+$/, "")}`;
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

export function formatReplHelp(style: Style): string {
  const row = (command: string, label: string) =>
    `  ${style.bold(style.accent(command.padEnd(8, " ")))} ${style.muted(label)}`;
  return (
    [
      style.bold(style.brand("Commands:")),
      row("/help", "show this help"),
      row("/clear", "clear the conversation and start a new session"),
      row("/exit", "quit (also /quit)"),
      style.muted("End a line with \\ to continue on the next line."),
    ].join("\n") + "\n"
  );
}

export function formatError(message: string, style: Style): string {
  return `${style.bold(style.err("error:"))} ${sanitizeTerminalText(message)}`;
}
