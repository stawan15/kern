import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentChange } from "../src/agent/loop.ts";
import type { ReplRuntime } from "../src/terminal/repl.ts";
import type { SessionStore, SessionSummary, SessionWriter } from "../src/session.ts";
import { displayWidth } from "../src/terminal/ansi.ts";
import { createStyle } from "../src/terminal/style.ts";
import {
  applySessionResume,
  applyTurnEvent,
  commandCompletions,
  completeCommand,
  connectProviderFromMenu,
  createTuiRenderCache,
  fetchModelsFromMenu,
  fetchProviderModelsForMenu,
  formatUsageSummary,
  cancelClosesProviderMenu,
  modelFetchCancelAction,
  osc52Copy,
  renderTuiFrame,
  parseTuiModeArg,
  questionViewportHeight,
  runTuiCommand,
  UndoAbortGuard,
  setTuiMode,
  setTuiModel,
  setupBlocksTurn,
  setupBlockedMessage,
  shouldUseTui,
  switchProviderFromMenu,
  toggleTuiMode,
  applyTuiShortcut,
  TUI_COMMANDS,
  TuiInputParser,
  TuiModel,
  type TuiCommandAgent,
  type TuiCommandContext,
  type TuiFrameOptions,
  type TuiHeaderInfo,
  type TuiItem,
} from "../src/terminal/tui.ts";
import { ProviderMenu } from "../src/terminal/provider-menu.ts";
import { SessionMenu } from "../src/terminal/session-menu.ts";
import { ApprovalPromptModel } from "../src/terminal/approval-prompt.ts";
import type { Effort, Mode } from "../src/types.ts";
import { buildSideBySideDiff } from "../src/tools/diff.ts";
import type { UsageSnapshot } from "../src/usage.ts";

const plain = createStyle(false);
const truecolor = createStyle(true, true);

const info = {
  version: "0.1.0",
  model: "opencode-go/deepseek-v4.1-flash",
  mode: "auto",
  cwd: "/Users/you/kern",
};

function frameOptions(model: TuiModel, overrides: Partial<TuiFrameOptions> = {}): TuiFrameOptions {
  return {
    width: 80,
    height: 24,
    style: plain,
    info,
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
    ...overrides,
  };
}

function feed(model: TuiModel, parser: TuiInputParser, data: string, pageSize = 10) {
  const results = [];
  for (const key of parser.feed(data)) results.push(model.handleKey(key, pageSize));
  return results;
}

test("TuiInputParser parses printable, control, arrow, page and paste sequences", () => {
  const parser = new TuiInputParser();
  expect(parser.feed("hi\r")).toEqual([
    { name: "text", text: "hi" },
    { name: "enter" },
  ]);
  expect(parser.feed("\x1b[A\x1b[B\x1b[C\x1b[D\x1b[H\x1b[F\x1b[3~\x1b[5~\x1b[6~")).toEqual([
    { name: "up" },
    { name: "down" },
    { name: "right" },
    { name: "left" },
    { name: "home" },
    { name: "end" },
    { name: "delete" },
    { name: "pageup" },
    { name: "pagedown" },
  ]);
  expect(parser.feed("\x03\x04\x7f\x15\x0b\x17")).toEqual([
    { name: "ctrl-c" },
    { name: "ctrl-d" },
    { name: "backspace" },
    { name: "ctrl-u" },
    { name: "ctrl-k" },
    { name: "ctrl-w" },
  ]);
  expect(parser.feed("\x1bOA\x1bOB\x1bOC\x1bOD")).toEqual([
    { name: "up" },
    { name: "down" },
    { name: "right" },
    { name: "left" },
  ]);
  expect(parser.feed("\x1b[")).toEqual([]);
  expect(parser.feed("A")).toEqual([{ name: "up" }]);
  expect(parser.feed("\x1b")).toEqual([]);
  expect(parser.hasPendingEscape()).toBe(true);
  expect(parser.flush()).toEqual([{ name: "esc" }]);
  expect(parser.hasPendingEscape()).toBe(false);
});

test("TuiInputParser handles split escape/application arrows and split paste terminators", () => {
  const arrows = new TuiInputParser();
  expect(arrows.feed("\x1b")).toEqual([]);
  expect(arrows.hasPendingEscape()).toBe(true);
  expect(arrows.feed("[A")).toEqual([{ name: "up" }]);
  expect(arrows.hasPendingEscape()).toBe(false);
  expect(arrows.feed("\x1bO")).toEqual([]);
  expect(arrows.feed("B")).toEqual([{ name: "down" }]);

  const paste = new TuiInputParser();
  expect(paste.feed("\x1b[200~hello\x1b[20")).toEqual([]);
  expect(paste.feed("1~world")).toEqual([
    { name: "paste", text: "hello" },
    { name: "text", text: "world" },
  ]);
});

test("TuiInputParser handles bracketed paste split across chunks", () => {
  const parser = new TuiInputParser();
  expect(parser.feed("a\x1b[200~line1\nline2")).toEqual([{ name: "text", text: "a" }]);
  expect(parser.feed(" more\x1b[201~b")).toEqual([
    { name: "paste", text: "line1\nline2 more" },
    { name: "text", text: "b" },
  ]);
});

test("TuiInputParser parses mouse wheel events and ignores clicks", () => {
  const parser = new TuiInputParser();
  expect(parser.feed("\x1b[<64;12;8M")).toEqual([{ name: "wheelup" }]);
  expect(parser.feed("\x1b[<65;12;8M")).toEqual([{ name: "wheeldown" }]);
  expect(parser.feed("\x1b[<68;12;8M")).toEqual([{ name: "wheelup" }]);
  expect(parser.feed("\x1b[<0;4;5M\x1b[<0;4;5m")).toEqual([]);
  expect(parser.feed("\x1b[<64;12")).toEqual([]);
  expect(parser.feed(";8M")).toEqual([{ name: "wheelup" }]);
});

test("TuiModel wheel scrolling moves transcript instead of input history", () => {
  const model = new TuiModel();
  model.history = ["old prompt"];
  model.setInput("draft");
  const pageup = model.handleKey({ name: "wheelup" });
  expect(pageup).toBeNull();
  expect(model.scrollOffset).toBe(3);
  expect(model.inputText()).toBe("draft");
  model.handleKey({ name: "wheelup" });
  expect(model.scrollOffset).toBe(6);
  model.handleKey({ name: "wheeldown" });
  expect(model.scrollOffset).toBe(3);
  model.handleKey({ name: "wheeldown" });
  model.handleKey({ name: "wheeldown" });
  expect(model.scrollOffset).toBe(0);
  expect(model.inputText()).toBe("draft");
  expect(model.historyIndex).toBe(-1);
});

test("TuiModel edits input by code point and keeps history", () => {
  const model = new TuiModel();
  const parser = new TuiInputParser();
  feed(model, parser, "hello");
  expect(model.inputText()).toBe("hello");
  expect(model.cursor).toBe(5);
  feed(model, parser, "\x1b[D\x1b[D");
  expect(model.cursor).toBe(3);
  feed(model, parser, "X");
  expect(model.inputText()).toBe("helXlo");
  feed(model, parser, "\x1b[3~\x7f");
  expect(model.inputText()).toBe("helo");
  feed(model, parser, "\x01!\x05");
  expect(model.inputText()).toBe("!helo");
  expect(model.cursor).toBe(5);
  feed(model, parser, "\x15");
  expect(model.inputText()).toBe("");
  feed(model, parser, "one two\x17");
  expect(model.inputText()).toBe("one ");
  feed(model, parser, "three");
  expect(model.inputText()).toBe("one three");
  feed(model, parser, "\x01\x0b");
  expect(model.inputText()).toBe("");

  feed(model, parser, "first\r");
  feed(model, parser, "second\r");
  expect(model.history).toEqual(["first", "second"]);
  feed(model, parser, "\x1b[A");
  expect(model.inputText()).toBe("second");
  feed(model, parser, "\x1b[A");
  expect(model.inputText()).toBe("first");
  feed(model, parser, "\x1b[B");
  expect(model.inputText()).toBe("second");
  feed(model, parser, "\x1b[B");
  expect(model.inputText()).toBe("");

  feed(model, parser, "draft");
  feed(model, parser, "\x1b[A");
  expect(model.inputText()).toBe("second");
  feed(model, parser, "!");
  expect(model.inputText()).toBe("second!");
  feed(model, parser, "\x1b[B");
  expect(model.inputText()).toBe("second!");
});

test("TuiModel preserves pasted newlines, ignores empty submits and supports clear", () => {
  const model = new TuiModel();
  const parser = new TuiInputParser();
  feed(model, parser, "  \r");
  expect(model.inputText()).toBe("");
  feed(model, parser, "\x1b[200~line1\nline2\tend\x1b[201~");
  expect(model.inputText()).toBe("line1\nline2    end");
  const actions = feed(model, parser, "\r");
  expect(actions).toEqual([{ action: "submit", text: "line1\nline2    end" }]);
  model.items.push({ kind: "user", text: "x" });
  model.recordTurn({ inputTokens: 10, outputTokens: 4, cacheReadTokens: 2 });
  model.clearConversation();
  expect(model.items).toEqual([]);
  expect(model.stats).toMatchObject({ turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
});

test("TuiModel handles Ctrl-C arm/exit, input clearing, busy interrupt and Ctrl-D", () => {
  const model = new TuiModel();
  const parser = new TuiInputParser();
  expect(feed(model, parser, "\x03")).toEqual([null]);
  expect(model.hintArmed).toBe(true);
  expect(feed(model, parser, "x")).toEqual([null]);
  expect(model.hintArmed).toBe(false);
  expect(feed(model, parser, "\x03")).toEqual([null]);
  expect(model.hintArmed).toBe(true);
  expect(feed(model, parser, "\x03")).toEqual([{ action: "exit" }]);

  const withText = new TuiModel();
  feed(withText, parser, "abc\x03");
  expect(withText.inputText()).toBe("");
  expect(withText.hintArmed).toBe(true);

  const busy = new TuiModel();
  busy.busy = true;
  expect(feed(busy, parser, "ignored")).toEqual([null]);
  expect(busy.inputText()).toBe("");
  expect(feed(busy, parser, "\x03")).toEqual([{ action: "interrupt" }]);
  busy.busy = false;
  expect(feed(busy, parser, "\x04")).toEqual([{ action: "exit" }]);
});

test("TuiModel Escape dismisses notices and PageUp/PageDown scroll transcript", () => {
  const model = new TuiModel();
  const parser = new TuiInputParser();
  model.addNotice({ title: "Commands", lines: ["/help show this panel"], footer: "esc to dismiss" });
  expect(feed(model, parser, "\x1b")).toEqual([]);
  expect(model.handleKey(parser.flush()[0]!)).toBeNull();
  expect(model.items).toHaveLength(0);
  expect(model.handleKey({ name: "esc" })).toBeNull();
  feed(model, parser, "\x1b[5~\x1b[5~\x1b[6~", 4);
  expect(model.scrollOffset).toBe(4);
  model.scrollOffset = 0;
  feed(model, parser, "\x1b[6~", 10);
  expect(model.scrollOffset).toBe(0);
});

test("TuiModel edits and positions input by grapheme clusters", () => {
  const model = new TuiModel();
  const family = "👨‍👩‍👧‍👦";
  const thai = "น้ำ";
  model.setInput(family + thai);
  expect(model.inputChars).toEqual([family, thai]);
  model.backspace();
  expect(model.inputText()).toBe(family);
  model.cursor = 0;
  model.deleteForward();
  expect(model.inputText()).toBe("");
  model.setInput(family + thai);
  const frame = renderTuiFrame(frameOptions(model, { width: 40, height: 12 }));
  expect(frame.cursorCol).toBe(4 + displayWidth(family + thai));
  expect(frame.lines.every((line) => displayWidth(line) <= 40)).toBe(true);

  model.setInput(family.repeat(50));
  const wide = renderTuiFrame(frameOptions(model, { width: 40, height: 12 }));
  expect(wide.lines.every((line) => displayWidth(line) <= 40)).toBe(true);
  expect(wide.cursorCol).toBeGreaterThanOrEqual(4);
  expect(wide.cursorCol).toBeLessThan(40);

  model.setInput("x".repeat(12_000));
  expect(model.inputChars).toHaveLength(8000);
  const capped = renderTuiFrame(frameOptions(model, { width: 40, height: 12 }));
  expect(capped.lines.every((line) => displayWidth(line) <= 40)).toBe(true);
});

test("renderTuiFrame lays out clean header, empty transcript, input and footer", () => {
  const model = new TuiModel();
  const frame = renderTuiFrame(frameOptions(model));
  expect(frame.lines).toHaveLength(24);
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);

  const text = frame.lines.join("\n");
  expect(frame.lines[0]).toBe("  >_ kern 0.1.0");
  expect(frame.lines[1]).toContain("opencode-go/deepseek-v4.1-flash");
  expect(frame.lines[1]).toContain("auto");
  expect(frame.lines[1]).toContain("/Users/you/kern");
  expect(frame.lines[2]).toBe("");
  // A single muted example hint replaces any welcome card; no borders or bars.
  expect(frame.lines[3]).toContain("Try: explain this repo");
  expect(frame.lines.slice(4, 20).every((line) => line === "")).toBe(true);
  expect(text).not.toContain("╭");
  expect(text).not.toContain("│");
  expect(text).not.toContain("Getting started");

  expect(frame.lines[20]).toBe("─".repeat(80));
  expect(frame.lines[21]).toContain("> Type a task, or / for commands...");
  expect(frame.lines[22]).toBe("─".repeat(80));
  expect(frame.lines[23]).toContain("? /help for commands");
  expect(frame.lines[23]).toContain("auto · opencode-go/deepseek-v4.1-flash");
  expect(frame.cursorVisible).toBe(true);
  expect(frame.cursorRow).toBe(21);
  expect(frame.cursorCol).toBe(4);
  expect(frame.transcriptHeight).toBe(17);
});

test("renderTuiFrame shows a clean setup prompt when no provider is connected", () => {
  const model = new TuiModel();
  const frame = renderTuiFrame(
    frameOptions(model, { width: 80, height: 24, setupRequired: true }),
  );
  const text = frame.lines.join("\n");
  expect(text).toContain("No provider connected · run /provider or press enter to connect");
  expect(text).toContain("> Run /provider to connect a provider...");
  expect(text).not.toContain("+ Add provider");
  expect(text).not.toContain("Providers");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);
});

test("renderTuiFrame truecolor styling strips back to the plain frame", () => {
  const model = new TuiModel();
  const plainFrame = renderTuiFrame(frameOptions(model));
  const colorFrame = renderTuiFrame(frameOptions(model, { style: truecolor }));
  const joined = colorFrame.lines.join("\n");
  expect(joined).toContain("\x1b[38;2;148;196;176m");
  expect(joined).toContain("\x1b[38;2;170;190;198m");
  const stripped = colorFrame.lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  expect(stripped).toEqual(plainFrame.lines);
});

test("renderTuiFrame 16-color styling strips back to the plain frame", () => {
  const model = new TuiModel();
  const plainFrame = renderTuiFrame(frameOptions(model));
  const colorFrame = renderTuiFrame(frameOptions(model, { style: createStyle(true) }));
  const joined = colorFrame.lines.join("\n");
  expect(joined).toContain("\x1b[36m");
  expect(joined).toContain("\x1b[94m");
  expect(joined).not.toContain("38;2;");
  const stripped = colorFrame.lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  expect(stripped).toEqual(plainFrame.lines);
});

test("renderTuiFrame sanitizes tabs and ANSI in header, footer and usage metadata", () => {
  const model = new TuiModel();
  const dirtyInfo = {
    version: "0.1.0\t\x1b[31m",
    model: "provider/\tmodel\n😀",
    mode: "auto\t",
    cwd: "/work/\tproject\nx",
    usage: "Go\t5h\n2% · \x1b[32m7d 38%",
  };
  const wide = renderTuiFrame(frameOptions(model, { width: 80, height: 16, info: dirtyInfo }));
  expect(wide.lines[0]).toBe("  >_ kern 0.1.0");
  expect(wide.lines[1]).toContain("provider/ model 😀");
  expect(wide.lines[1]).toContain("/work/ project x");
  expect(wide.lines[2]).toBe("  Go 5h 2% · 7d 38%");
  const wideText = wide.lines.join("\n");
  expect(wideText).not.toContain("\t");
  expect(wideText).not.toContain("\x1b");
  expect(wide.lines[15]).toContain("auto · provider/ model 😀");
  for (const width of [20, 30, 40]) {
    const narrow = renderTuiFrame(frameOptions(model, { width, height: 16, info: dirtyInfo }));
    for (const line of narrow.lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(width);
      expect(line).not.toContain("\t");
      expect(line).not.toContain("\x1b");
    }
  }
});

test("renderTuiFrame adapts to narrow 40-column layouts without overflow", () => {
  const model = new TuiModel();
  const frame = renderTuiFrame(frameOptions(model, { width: 40, height: 12 }));
  expect(frame.lines).toHaveLength(12);
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(40);
  const text = frame.lines.join("\n");
  expect(text).toContain(">_ kern 0.1.0");
  expect(frame.lines[8]).toBe("─".repeat(40));
  expect(frame.lines[9]).toContain("> Type a task");
  expect(frame.lines[10]).toBe("─".repeat(40));
  expect(frame.lines[11]).toContain("auto · opencode-go");
  expect(frame.cursorCol).toBeLessThan(40);
  expect(frame.transcriptHeight).toBeGreaterThan(0);
});

test("renderTuiFrame keeps the minimal header bounded with wide grapheme truncation", () => {
  const model = new TuiModel();
  const frame = renderTuiFrame(
    frameOptions(model, {
      width: 40,
      height: 16,
      info: { ...info, cwd: "/Users/you/ab/😀/project", model: "provider/very-long-model-😀" },
    }),
  );
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(40);
  expect(frame.lines[0]).toBe("  >_ kern 0.1.0");
  expect(frame.lines[1]).toContain("provider/");
  expect(frame.lines[2]).toBe("");
  expect(frame.lines.slice(0, 3).join("\n")).not.toContain("╭");
});

test("renderTuiFrame renders sanitized warn and err notice blocks", () => {
  const model = new TuiModel();
  model.pushItem({
    kind: "notice",
    title: "Warn \x1b[31mtitle\x1b[0m",
    lines: ["body \x1b[32mline\x1b[0m"],
    footer: "footer",
    tone: "warn",
  });
  const colored = renderTuiFrame(frameOptions(model, { width: 60, height: 20, style: createStyle(true) }));
  expect(colored.lines.join("\n")).toContain("\x1b[33mWarn title");
  const coloredTranscript = colored.lines.slice(3, 3 + colored.transcriptHeight).join("\n");
  expect(coloredTranscript).not.toMatch(/[╭╮╰╯─│]/);
  expect(colored.lines.join("\n")).toContain("body line");
  expect(colored.lines.join("\n")).toContain("footer");
  const plain = renderTuiFrame(frameOptions(model, { width: 60, height: 20 }));
  expect(plain.lines.join("\n")).not.toContain("\x1b");
  expect(plain.lines.join("\n")).toContain("Warn title");

  model.pushItem({
    kind: "notice",
    title: "Error \x1b[31mtitle\x1b[0m",
    lines: ["failure"],
    footer: "footer \x1b[32mclean\x1b[0m",
    tone: "err",
  });
  const errFrame = renderTuiFrame(frameOptions(model, { width: 60, height: 30, style: createStyle(true) }));
  expect(errFrame.lines.join("\n")).toContain("\x1b[31mError title");
  const errTranscript = errFrame.lines.slice(3, 3 + errFrame.transcriptHeight).join("\n");
  expect(errTranscript).not.toMatch(/[╭╮╰╯─│]/);
  expect(errFrame.lines.join("\n")).toContain("footer clean");
  expect(errFrame.lines.join("\n")).not.toContain("\x1b[32mclean");
});

test("renderTuiFrame wraps long notice titles, lines and footers within narrow widths", () => {
  const model = new TuiModel();
  model.pushItem({
    kind: "notice",
    title: "Notice \x1b[31m" + "น้ำ".repeat(8) + "\x1b[0m",
    lines: ["body\t" + "😀".repeat(12), "\x1b[32msecond line\x1b[0m"],
    footer: "footer " + "x".repeat(40),
    tone: "brand",
  });
  for (const width of [20, 40]) {
    const plainFrame = renderTuiFrame(frameOptions(model, { width, height: 24 }));
    for (const line of plainFrame.lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(width);
      expect(line).not.toContain("\t");
      expect(line).not.toContain("\x1b");
    }
    const text = plainFrame.lines.join("\n");
    expect(text).toContain("Notice");
    expect(text).toContain("body");
    expect(text).toContain("second line");
    expect(text).toContain("footer");
    const transcript = plainFrame.lines.slice(3, 3 + plainFrame.transcriptHeight).join("\n");
    expect(transcript).not.toMatch(/[╭╮╰╯─│]/);
    const colorFrame = renderTuiFrame(
      frameOptions(model, { width, height: 24, style: createStyle(true) }),
    );
    for (const line of colorFrame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
    const joined = colorFrame.lines.join("\n");
    expect(joined).toContain("\x1b[2m");
    expect(joined).not.toContain("\x1b[31m");
    expect(joined).not.toContain("\x1b[32m");
  }
});

test("renderTuiFrame shows custom menu labels in the input box", () => {
  const model = new TuiModel();
  model.pushItem({ kind: "notice", title: "Session", lines: ["resume"] });
  const menu = { lines: ["one"], hint: "enter select", label: "session menu" };
  const frame = renderTuiFrame(frameOptions(model, { width: 60, height: 16, menu }));
  expect(frame.lines[13]).toContain("> session menu");
  const fallback = renderTuiFrame(
    frameOptions(model, { width: 60, height: 16, menu: { lines: ["one"], hint: "hint" } }),
  );
  expect(fallback.lines[13]).toContain("> provider menu");
});

test("renderTuiFrame shows input, cursor, busy spinner and exit hint", () => {
  const model = new TuiModel();
  model.setInput("hello");
  model.cursor = 2;
  const idle = renderTuiFrame(frameOptions(model));
  expect(idle.lines[21]).toContain("> hello");
  expect(idle.cursorVisible).toBe(true);
  expect(idle.cursorCol).toBe(4 + 2);

  model.busy = true;
  model.spinner = 1;
  const busy = renderTuiFrame(frameOptions(model));
  expect(busy.lines[21]).toContain("> working...");
  expect(busy.cursorVisible).toBe(false);
  expect(busy.lines[23]).toContain("\\ working... · ctrl+c interrupt");

  model.busy = false;
  model.hintArmed = true;
  const armed = renderTuiFrame(frameOptions(model));
  expect(armed.lines[23]).toContain("Press Ctrl-C again to exit");
  expect(armed.lines.join("\n")).not.toContain("Getting started");
});

test("applyTurnEvent and footer report concurrent active tool counts", () => {
  const model = new TuiModel();
  const state: { assistant?: Extract<TuiItem, { kind: "assistant" }> } = {};
  const display = (name: string) => ({
    name,
    target: "x",
    detail: "1 line",
    ok: true,
    durationMs: 2,
  });
  applyTurnEvent(model, { type: "tool_start", name: "read", target: "a" }, state);
  applyTurnEvent(model, { type: "tool_start", name: "grep", target: "b" }, state);
  applyTurnEvent(model, { type: "tool_start", name: "glob", target: "c" }, state);
  expect(model.activeTool).toEqual({ name: "glob", target: "c" });
  expect(model.activeToolCount).toBe(3);
  model.busy = true;
  const busy = renderTuiFrame(frameOptions(model, { width: 110, busyElapsedMs: 2300 }));
  expect(busy.lines[23]).toContain("glob +2 more running... · ctrl+c interrupt · 2.3s");
  applyTurnEvent(model, { type: "tool", display: display("read") }, state);
  expect(model.activeTool).toEqual({ name: "glob", target: "c" });
  expect(model.activeToolCount).toBe(2);
  applyTurnEvent(model, { type: "tool", display: display("grep") }, state);
  applyTurnEvent(model, { type: "tool", display: display("glob") }, state);
  expect(model.activeTool).toBeUndefined();
  expect(model.activeToolCount).toBe(0);
  applyTurnEvent(model, { type: "tool_start", name: "bash", target: "test" }, state);
  applyTurnEvent(model, { type: "error", message: "boom" }, state);
  expect(model.activeTool).toBeUndefined();
  expect(model.activeToolCount).toBe(0);
});

test("renderTuiFrame shows compact context usage and busy elapsed time in the footer", () => {
  const model = new TuiModel();
  const withContext = renderTuiFrame(
    frameOptions(model, { info: { ...info, context: "ctx 12%" } }),
  );
  expect(withContext.lines[23]).toContain("auto · opencode-go/deepseek-v4.1-flash · ctx 12%");

  const colored = createStyle(true);
  const warning = renderTuiFrame(
    frameOptions(model, {
      style: colored,
      info: { ...info, context: "ctx 88%", contextTone: "warn" },
    }),
  );
  expect(warning.lines[23]).toContain("\x1b[33mctx 88%");
  const critical = renderTuiFrame(
    frameOptions(model, {
      style: colored,
      info: { ...info, context: "ctx 97%", contextTone: "err" },
    }),
  );
  expect(critical.lines[23]).toContain("\x1b[31mctx 97%");
  const plainTone = renderTuiFrame(
    frameOptions(model, { info: { ...info, context: "ctx 97%", contextTone: "err" } }),
  );
  expect(plainTone.lines[23]).toContain("ctx 97%");
  expect(plainTone.lines[23]).not.toContain("\x1b");

  const narrow = renderTuiFrame(
    frameOptions(model, { width: 42, info: { ...info, context: "ctx 12%" } }),
  );
  expect(narrow.lines[23]).toContain("auto · opencode-go");
  expect(narrow.lines[23]).not.toContain("ctx 12%");
  for (const line of narrow.lines) expect(displayWidth(line)).toBeLessThanOrEqual(42);

  model.busy = true;
  model.activeTool = { name: "bash", target: "bun test" };
  const busy = renderTuiFrame(
    frameOptions(model, { width: 90, busyElapsedMs: 12_300 }),
  );
  expect(busy.lines[23]).toContain("bash running... · ctrl+c interrupt · 12.3s");

  model.activeTool = undefined;
  const working = renderTuiFrame(frameOptions(model, { width: 110, busyElapsedMs: 900 }));
  expect(working.lines[23]).toContain("working... · ctrl+c interrupt · 900ms");
});

test("renderTuiFrame keeps long input windowed and cursor in bounds", () => {
  const model = new TuiModel();
  model.setInput("x".repeat(200));
  const frame = renderTuiFrame(frameOptions(model, { width: 40, height: 12 }));
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(40);
  expect(frame.cursorVisible).toBe(true);
  expect(frame.cursorCol).toBeLessThan(40);
  expect(frame.lines[9]).toContain("xxxx");
});

test("renderTuiFrame renders conversation items, notices, wrapping and scrolling", () => {
  const model = new TuiModel();
  const items: TuiItem[] = [
    { kind: "user", text: "please fix the long line" },
    {
      kind: "assistant",
      text: "## Plan\n\nUse `edit` on the file.\n\n" + "น้ำ".repeat(40) + " 😀😀",
    },
    { kind: "tool", display: { name: "bash", target: "bun test", detail: undefined, ok: true, durationMs: 1200 } },
    { kind: "receipt", receipt: { durationMs: 1500, tools: 1, usage: { inputTokens: 1200, outputTokens: 180 } } },
    { kind: "error", message: "boom" },
    { kind: "notice", title: "Commands", lines: ["/help show this panel"], footer: "esc to dismiss", tone: "brand" },
  ];
  model.items = items;
  const frame = renderTuiFrame(frameOptions(model, { width: 60, height: 30 }));
  expect(frame.lines).toHaveLength(30);
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(60);
  const text = frame.lines.join("\n");
  expect(text).toContain("> please fix the long line");
  expect(text).toContain("Plan");
  expect(text).toContain("bun test");
  expect(text).toContain("ok");
  expect(text).toContain("error: boom");
  expect(text).toContain("Commands");
  expect(text).not.toContain("│ Commands");
  expect(text).not.toContain("\uFFFD");

  model.items = Array.from({ length: 40 }, (_, i) => ({ kind: "assistant" as const, text: `line-${i + 1}` }));
  const bottom = renderTuiFrame(frameOptions(model, { width: 60, height: 20 }));
  expect(bottom.lines.join("\n")).toContain("line-40");
  expect(bottom.lines.join("\n")).not.toContain("line-1\n");
  const scrolled = renderTuiFrame(frameOptions(model, { width: 60, height: 20, scrollOffset: 10 }));
  expect(scrolled.scrollOffset).toBeGreaterThan(0);
  expect(scrolled.lines.join("\n")).toContain("line-");
  expect(scrolled.lines.join("\n")).not.toBe(bottom.lines.join("\n"));
  const tooFar = renderTuiFrame(frameOptions(model, { width: 60, height: 20, scrollOffset: 9999 }));
  expect(tooFar.scrollOffset).toBeGreaterThan(0);
  expect(tooFar.lines.join("\n")).toContain("line-1");
});

test("renderTuiFrame keeps multiline errors/notices inside fixed single-line rows", () => {
  const model = new TuiModel();
  model.pushItem({ kind: "error", message: "first line\nsecond line" });
  model.pushItem({ kind: "notice", title: "Commands", lines: ["one\ntwo"], footer: "esc to dismiss" });
  const frame = renderTuiFrame(frameOptions(model, { width: 50, height: 20 }));
  expect(frame.lines).toHaveLength(20);
  for (const line of frame.lines) {
    expect(line).not.toContain("\n");
    expect(displayWidth(line)).toBeLessThanOrEqual(50);
  }
  const text = frame.lines.join("\n");
  expect(text).toContain("first line");
  expect(text).toContain("second line");
  expect(text).toContain("Commands");
  expect(text).not.toContain("│ Commands");
});

test("renderTuiFrame sanitizes list indentation and keeps over-indented lists bounded", () => {
  const model = new TuiModel();
  model.pushItem({ kind: "assistant", text: "\t- tab indented\r item" });
  model.pushItem({ kind: "assistant", text: `${" ".repeat(60)}- over indented item with words` });
  model.pushItem({
    kind: "assistant",
    text: "1234567890123456789012345678901234567890. long numeric marker",
  });
  const frame = renderTuiFrame(frameOptions(model, { width: 40, height: 24 }));
  for (const line of frame.lines) {
    expect(line).not.toContain("\r");
    expect(displayWidth(line)).toBeLessThanOrEqual(40);
  }
  const text = frame.lines.join("\n");
  expect(text).toContain("- tab indented item");
  expect(text).toContain("- over");
  expect(text).toContain("indented");
  expect(text).toContain("words");
  expect(text).toContain("marker");
});

test("renderTuiFrame renders markdown tables as box previews and leaves fenced tables raw", () => {
  const model = new TuiModel();
  const markdown = [
    "### Main pieces",
    "",
    "| Area | Files | Responsibility |",
    "| --- | --- | --- |",
    "| CLI & config | `src/args.ts`, `src/cli.ts` | Flag parsing and runtime config |",
    "| Terminal UI | `src/terminal/tui.ts` | Full-screen alt-screen TUI |",
    "",
    "After table",
  ].join("\n");
  model.pushItem({ kind: "assistant", text: markdown });
  const frame = renderTuiFrame(frameOptions(model, { width: 80, height: 30 }));
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);
  const text = frame.lines.join("\n");
  expect(text).toContain("┌");
  expect(text).toContain("│ Area");
  expect(text).toContain("CLI & config");
  expect(text).toContain("src/args.ts");
  expect(text).toContain("After table");
  expect(text).not.toContain("| --- |");
  expect(text).not.toContain("| Area |");
  expect(text).not.toContain("**");

  const fenced = new TuiModel();
  fenced.pushItem({
    kind: "assistant",
    text: "```\n| A | B |\n| --- | --- |\n| 1 | 2 |\n```",
  });
  const fencedFrame = renderTuiFrame(frameOptions(fenced, { width: 80, height: 24 }));
  const fencedText = fencedFrame.lines.join("\n");
  expect(fencedText).toContain("| A | B |");
  expect(fencedText).toContain("| --- | --- |");
  expect(fencedText).not.toContain("┌");
});

test("renderTuiFrame keeps list-pipe lines raw and carries code fences across assistant items", () => {
  const listModel = new TuiModel();
  listModel.pushItem({
    kind: "assistant",
    text: "- item | not a table\n  | --- | --- |\n  | x | y |",
  });
  const listFrame = renderTuiFrame(frameOptions(listModel, { width: 80, height: 24 }));
  expect(listFrame.lines.join("\n")).not.toContain("┌");
  expect(listFrame.lines.join("\n")).toContain("item | not a table");

  const splitFence = new TuiModel();
  splitFence.pushItem({ kind: "assistant", text: "```\n| A | B |" });
  splitFence.pushItem({
    kind: "tool",
    display: { name: "read", target: "x.ts", ok: true, durationMs: 1 },
  });
  splitFence.pushItem({ kind: "assistant", text: "| --- | --- |\n| 1 | 2 |\n```" });
  const splitFrame = renderTuiFrame(frameOptions(splitFence, { width: 80, height: 30 }));
  const splitText = splitFrame.lines.join("\n");
  expect(splitText).not.toContain("┌");
  expect(splitText).toContain("| A | B |");
  expect(splitText).toContain("| --- | --- |");
  expect(splitText).toContain("read");

  const nonFence = new TuiModel();
  nonFence.pushItem({ kind: "assistant", text: "```foo bar is not a fence" });
  nonFence.pushItem({ kind: "tool", display: { name: "read", target: "x.ts", ok: true, durationMs: 1 } });
  nonFence.pushItem({
    kind: "assistant",
    text: "| A | B |\n| --- | --- |\n| 1 | 2 |",
  });
  const nonFenceFrame = renderTuiFrame(frameOptions(nonFence, { width: 80, height: 30 }));
  expect(nonFenceFrame.lines.join("\n")).toContain("┌");
});

test("renderTuiFrame wraps markdown lists with hanging indent and no literal markers", () => {
  const model = new TuiModel();
  model.pushItem({
    kind: "assistant",
    text: "- **`src/cli.ts`** — flag parsing and configuration resolution for providers, models and sessions without breaking words",
  });
  const frame = renderTuiFrame(frameOptions(model, { width: 44, height: 20 }));
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(44);
  const text = frame.lines.join("\n");
  expect(text).not.toContain("**");
  expect(text).not.toContain("`");
  const transcript = frame.lines.slice(3, 3 + frame.transcriptHeight);
  const bulletLines = transcript.filter((line) => line.startsWith("  - "));
  expect(bulletLines.length).toBe(1);
  expect(bulletLines[0]).toContain("flag parsing");
  const continuation = transcript.filter((line) => line.startsWith("    ") && line.trim().length > 0);
  expect(continuation.length).toBeGreaterThanOrEqual(1);
  const joined = continuation.join(" ").replace(/\s+/g, " ");
  expect(joined).toContain("configuration resolution");
});

test("renderTuiFrame shows a slash-command palette with descriptions", () => {
  const model = new TuiModel();
  model.setInput("/m");
  const frame = renderTuiFrame(frameOptions(model, { width: 80, height: 16 }));
  expect(frame.lines).toHaveLength(16);
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);
  const paletteText = frame.lines.join("\n");
  expect(paletteText).toContain("/model");
  expect(paletteText).toContain("pick or set model id");
  expect(paletteText).toContain("/mode");
  expect(paletteText).toContain("show or set mode: auto, plan or ask");
  expect(paletteText).toMatch(/\n {4}\/model\s+pick or set model id/);
  const modelRow = frame.lines.find((line) => line.includes("pick or set model id"));
  expect(modelRow).toBeDefined();
  expect(modelRow).not.toContain("·");
  expect(modelRow).not.toContain("•");
  expect(frame.lines[15]).toContain("/model /mode");

  model.setInput("/e");
  for (const width of [10, 15, 20, 24, 30, 40]) {
    const narrow = renderTuiFrame(frameOptions(model, { width, height: 16 }));
    for (const line of narrow.lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
    expect(narrow.lines.some((line) => /^\s{4}\//.test(line))).toBe(true);
  }

  model.setInput("/");
  const capped = renderTuiFrame(frameOptions(model, { width: 80, height: 16 }));
  expect(capped.lines.join("\n")).toContain("more commands");
  expect(capped.lines.join("\n")).not.toContain("pick or set model id");
  for (const line of capped.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);

  for (const closedInput of ["/model ", "/m\n", completeCommand("/mode") ?? ""]) {
    model.setInput(closedInput);
    const closed = renderTuiFrame(frameOptions(model, { width: 80, height: 16 }));
    expect(closed.lines.join("\n")).not.toContain("pick or set model id");
    expect(closed.lines[15]).not.toContain("tab complete");
  }
  expect(completeCommand("/mode")).toBe("/mode ");

  model.setInput("/zzz");
  const none = renderTuiFrame(frameOptions(model, { width: 80, height: 16 }));
  expect(none.lines.join("\n")).not.toContain("pick or set model id");
});

test("renderTuiFrame handles narrow and wide widths with bounded lines and cursor", () => {
  const model = new TuiModel();
  for (const width of [10, 15, 20, 40, 80, 200]) {
    const frame = renderTuiFrame(frameOptions(model, { width, height: 12 }));
    expect(frame.lines).toHaveLength(12);
    for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
    expect(frame.cursorCol).toBeGreaterThanOrEqual(0);
    expect(frame.cursorCol).toBeLessThan(width);
    if (width === 10) expect(frame.lines[0]).toContain("kern");
  }
});

test("renderTuiFrame keeps short heights bounded with header, notice and palette", () => {
  const model = new TuiModel();
  model.pushItem({ kind: "notice", title: "Notice", lines: ["hello world"], footer: "dismiss" });
  for (const height of [5, 6, 7, 8, 9]) {
    for (const input of ["", "/m"]) {
      model.setInput(input);
      for (const infoOverride of [info, { ...info, usage: "Go 5h 2% · 7d 38% · 30d 55%" }]) {
        const frame = renderTuiFrame(
          frameOptions(model, { width: 30, height, info: infoOverride }),
        );
        expect(frame.lines).toHaveLength(height);
        for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(30);
      }
    }
  }
});

test("renderTuiFrame shows a scroll indicator in the footer while scrolled up", () => {
  const model = new TuiModel();
  model.items = Array.from({ length: 30 }, (_, i) => ({ kind: "assistant" as const, text: `line-${i + 1}` }));
  const scrolled = renderTuiFrame(frameOptions(model, { width: 80, height: 20, scrollOffset: 20 }));
  expect(scrolled.lines[19]).toContain("^ scrolled 20 lines");
  expect(scrolled.lines[19]).toContain("PgDn bottom");
  expect(scrolled.lines[19]).toContain("auto · opencode-go/deepseek-v4.1-flash");
  const bottom = renderTuiFrame(frameOptions(model, { width: 80, height: 20, scrollOffset: 0 }));
  expect(bottom.lines[19]).toContain("? /help for commands");
  expect(bottom.lines[19]).not.toContain("scrolled up");
});

test("renderTuiFrame reuses cached transcript items and invalidates streaming text", () => {
  const model = new TuiModel();
  const item: TuiItem = { kind: "assistant", text: "hello" };
  model.items = [item];
  const cache = createTuiRenderCache();
  const first = renderTuiFrame(frameOptions(model, { width: 60, height: 20 }), cache);
  expect(first.lines.join("\n")).toContain("hello");
  expect(cache.itemLines.get(item)?.lines.length).toBeGreaterThan(0);
  item.text += " world";
  const second = renderTuiFrame(frameOptions(model, { width: 60, height: 20 }), cache);
  expect(second.lines.join("\n")).toContain("hello world");
});

test("TuiInputParser parses shift-tab and newline sequences", () => {
  const parser = new TuiInputParser();
  expect(parser.feed("\x1b[Z")).toEqual([{ name: "shift-tab" }]);
  expect(parser.feed("\x1b\r\x1b[13;2u\n\x1b[27;2;13~")).toEqual([
    { name: "newline" },
    { name: "newline" },
    { name: "newline" },
    { name: "newline" },
  ]);
});

test("TuiModel switches modes with shift-tab and supports multiline entry", () => {
  const model = new TuiModel();
  const parser = new TuiInputParser();
  expect(feed(model, parser, "\x1b[Z")).toEqual([{ action: "toggle-mode" }]);
  expect(model.inputText()).toBe("");
  feed(model, parser, "a\\\r");
  expect(model.inputText()).toBe("a\n");
  expect(model.cursor).toBe(2);
  feed(model, parser, "b\nc");
  expect(model.inputText()).toBe("a\nb\nc");
  expect(feed(model, parser, "\r")).toEqual([{ action: "submit", text: "a\nb\nc" }]);

  feed(model, parser, "x\\\\\r");
  expect(model.inputText()).toBe("");
  expect(model.history.at(-1)).toBe("x\\\\");

  model.busy = true;
  expect(feed(model, parser, "\x1b[Z")).toEqual([null]);
  expect(model.inputText()).toBe("");
});

test("slash command completion and hint helpers", () => {
  expect(commandCompletions("/m")).toEqual(["/model", "/mode"]);
  expect(commandCompletions("/s")).toEqual(["/status", "/sessions", "/sandbox"]);
  expect(commandCompletions("hello")).toEqual([]);
  expect(commandCompletions("/model x")).toEqual([]);
  expect(completeCommand("/m")).toBe("/mode");
  expect(completeCommand("/mod")).toBe("/mode");
  expect(completeCommand("/mode")).toBe("/mode ");
  expect(completeCommand("/model")).toBe("/model ");
  expect(completeCommand("/s")).toBe("/status ");
  expect(completeCommand("/p")).toBe("/provider ");
  expect(completeCommand("/u")).toBe("/usage ");
  expect(commandCompletions("/up")).toEqual(["/update"]);
  expect(completeCommand("/up")).toBe("/update ");
  expect(completeCommand("/ef")).toBe("/effort ");
  expect(commandCompletions("/e")).toEqual(["/effort", "/export", "/exit"]);
  expect(completeCommand("/")).toBe("/help ");
  expect(completeCommand("hello")).toBeNull();
  expect(completeCommand("/zzz")).toBeNull();
  const custom = [{ name: "/review", description: "Review changes" }];
  expect(commandCompletions("/rev", custom)).toEqual(["/review"]);
  expect(completeCommand("/rev", custom)).toBe("/review ");
  expect(commandCompletions("/m", custom)).toEqual(["/model", "/mode"]);

  const model = new TuiModel();
  const parser = new TuiInputParser();
  feed(model, parser, "/m");
  expect(feed(model, parser, "\t")).toEqual([{ action: "complete" }]);
  expect(model.inputText()).toBe("/m");
});

test("renderTuiFrame palette includes custom slash commands", () => {
  const model = new TuiModel();
  const parser = new TuiInputParser();
  feed(model, parser, "/rev");
  const frame = renderTuiFrame(
    frameOptions(model, {
      commands: [{ name: "/review", description: "Review changed files" }],
    }),
  );
  const text = frame.lines.join("\n");
  expect(text).toContain("/review");
  expect(text).toContain("Review changed files");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);
});

test("runTuiCommand /help lists custom commands in their own group", async () => {
  const h = makeCommandContext();
  h.ctx.commands = [{ name: "/review", description: "Review changes" }];
  await runTuiCommand("/help", h.ctx);
  const lines = lastNoticeLines(h.model);
  const text = lines.join("\n");
  expect(text).toContain("CUSTOM /review");
  expect(lines.findIndex((line) => line.startsWith("CUSTOM"))).toBeGreaterThan(
    lines.findIndex((line) => line.includes("/allow-sensitive")),
  );
});

test("SessionMenu preview stays visible in a short viewport with many sessions", () => {
  const now = Date.parse("2026-12-30T00:00:00.000Z");
  const sessions = Array.from({ length: 30 }, (_, index) => ({
    id: `20261230-000000-${String(index).padStart(3, "0")}`,
    cwd: "/work",
    provider: "openai",
    model: "gpt",
    created: "2026-12-30T00:00:00.000Z",
    messages: 2,
    updated: now - index * 1000,
    preview: `preview number ${index}`,
  }));
  const menu = new SessionMenu({ cwd: "/work" });
  menu.setSessions(sessions);
  const panel = menu.renderPanel(70, plain);
  const model = new TuiModel();
  const frame = renderTuiFrame(
    frameOptions(model, {
      width: 70,
      height: 12,
      menu: {
        lines: panel.lines,
        hint: panel.hint,
        focus: panel.focus,
        label: "session menu",
      },
    }),
  );
  const text = frame.lines.join("\n");
  expect(text).toContain("20261230-000000-000");
  expect(text).toContain("preview number 0");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(70);
});

test("TuiModel tracks per-session usage stats and copies last answer", () => {
  const model = new TuiModel();
  const started = model.stats.startedAt;
  model.recordTurn({ inputTokens: 10, outputTokens: 4, cacheReadTokens: 2 });
  model.recordTurn({ inputTokens: 5 });
  expect(model.stats).toMatchObject({ turns: 2, inputTokens: 15, outputTokens: 4, cacheReadTokens: 2 });
  expect(formatUsageSummary(model.stats, started + 1500)).toBe(
    "2 turns · 15 in / 4 out · 2 cached · 1.5s elapsed",
  );
  expect(formatUsageSummary({ turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, startedAt: 1000 }, 1000)).toBe(
    "0 turns · 0 in / 0 out · 0ms elapsed",
  );
  model.pushItem({ kind: "assistant", text: "first" });
  model.pushItem({ kind: "assistant", text: "last" });
  model.pushItem({ kind: "user", text: "question" });
  expect(model.lastAssistantText()).toBe("last");
  const seq = osc52Copy("last");
  expect(seq.startsWith("\x1b]52;c;")).toBe(true);
  expect(seq.endsWith("\x07")).toBe(true);
  expect(Buffer.from(seq.slice(7, -1), "base64").toString("utf8")).toBe("last");
});

test("renderTuiFrame grows the input box for multiline drafts and keeps the cursor visible", () => {
  const model = new TuiModel();
  model.setInput("line1\nline2");
  const frame = renderTuiFrame(frameOptions(model, { width: 50, height: 24 }));
  expect(frame.lines).toHaveLength(24);
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(50);
  expect(frame.lines[19]).toBe("─".repeat(50));
  expect(frame.lines[20]).toContain("> line1");
  expect(frame.lines[21]).toContain("  line2");
  expect(frame.lines[22]).toBe("─".repeat(50));
  expect(frame.lines[23]).toContain("auto · opencode-go");
  expect(frame.transcriptHeight).toBe(16);
  expect(frame.cursorRow).toBe(21);
  expect(frame.cursorCol).toBe(9);
  expect(frame.cursorVisible).toBe(true);

  model.setInput("l1\nl2\nl3\nl4\nl5");
  const scrolled = renderTuiFrame(frameOptions(model, { width: 30, height: 24 }));
  expect(scrolled.lines[18]).toContain("l2");
  expect(scrolled.lines[19]).toContain("l3");
  expect(scrolled.lines[20]).toContain("l4");
  expect(scrolled.lines[21]).toContain("l5");
  expect(scrolled.lines[18]).not.toContain("l1");
  expect(scrolled.cursorRow).toBe(21);
  for (const line of scrolled.lines) expect(displayWidth(line)).toBeLessThanOrEqual(30);

  model.setInput("end\n");
  const trailing = renderTuiFrame(frameOptions(model, { width: 40, height: 20 }));
  expect(trailing.lines[15]).toBe("─".repeat(40));
  expect(trailing.lines[16]).toContain("> end");
  expect(trailing.lines[17]).toContain("  ");
  expect(trailing.cursorRow).toBe(17);
  expect(trailing.cursorCol).toBe(4);

  const short = renderTuiFrame(frameOptions(model, { width: 10, height: 5 }));
  expect(short.lines).toHaveLength(5);
  for (const line of short.lines) expect(displayWidth(line)).toBeLessThanOrEqual(10);
});

test("renderTuiFrame shows side-by-side edit/write diff cards in minimal layout", () => {
  const model = new TuiModel();
  const diff = buildSideBySideDiff("src/a.ts", "one\ntwo\nthree\n", "one\nTWO\nthree\n");
  model.items = [
    {
      kind: "tool",
      display: { name: "edit", target: "src/a.ts", detail: "+1 -1", ok: true, durationMs: 10 },
      diff,
    },
  ];
  const frame = renderTuiFrame(frameOptions(model, { width: 90, height: 24 }));
  const text = frame.lines.join("\n");
  expect(text).toContain("src/a.ts");
  expect(text).toContain("│");
  expect(text).toContain("2 - two");
  expect(text).toContain("2 + TWO");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(90);

  const narrow = renderTuiFrame(frameOptions(model, { width: 44, height: 24 }));
  const narrowText = narrow.lines.join("\n");
  expect(narrowText).toContain("2 - two");
  expect(narrowText).toContain("2 + TWO");
  expect(narrow.lines.find((line) => line.includes("2 - two")) ?? "").not.toContain("│");
  for (const line of narrow.lines) expect(displayWidth(line)).toBeLessThanOrEqual(44);
});

test("renderTuiFrame shows active tool and retry wait status while busy", () => {
  const model = new TuiModel();
  model.busy = true;
  model.activeTool = { name: "grep", target: "alpha in src" };
  const toolFrame = renderTuiFrame(frameOptions(model, { width: 60, height: 16 }));
  expect(toolFrame.lines[13]).toContain("> grep");
  expect(toolFrame.lines[13]).toContain("alpha in src");
  expect(toolFrame.lines[15]).toContain("grep running... · ctrl+c interrupt");
  expect(toolFrame.cursorVisible).toBe(false);
  for (const line of toolFrame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(60);

  model.retryInfo = { attempt: 1, maxRetries: 2, delayMs: 2000, reason: "HTTP 429", status: 429 };
  const retryFrame = renderTuiFrame(frameOptions(model, { width: 80, height: 16 }));
  expect(retryFrame.lines[15]).toContain("retry 1/2 in 2.0s (HTTP 429 rate limited)");
  expect(retryFrame.lines[15]).toContain("ctrl+c interrupt");
  expect(retryFrame.lines.join("\n")).not.toContain("working...");

  const narrow = renderTuiFrame(frameOptions(model, { width: 30, height: 16 }));
  for (const line of narrow.lines) expect(displayWidth(line)).toBeLessThanOrEqual(30);

  model.busy = false;
  model.retryInfo = undefined;
  model.activeTool = undefined;
  model.setInput("/m");
  const hint = renderTuiFrame(frameOptions(model, { width: 80, height: 16 }));
  expect(hint.lines[15]).toContain("/model /mode");
  model.setInput("/zzz");
  const noHint = renderTuiFrame(frameOptions(model, { width: 80, height: 16 }));
  expect(noHint.lines[15]).toContain("/help for commands");
  expect(noHint.lines[15]).not.toContain("? /help");
});

interface CommandContextOptions {
  provider?: string;
  model?: string;
  effort?: Effort;
  listProviders?: ReplRuntime["listProviders"];
  switchProvider?: ReplRuntime["switchProvider"];
  usage?: TuiCommandContext["usage"];
  onProviderChanged?: TuiCommandContext["onProviderChanged"];
  openProviderMenu?: TuiCommandContext["openProviderMenu"];
  openModelMenu?: TuiCommandContext["openModelMenu"];
  openSessionMenu?: TuiCommandContext["openSessionMenu"];
  compactConversation?: TuiCommandContext["compactConversation"];
  undo?: TuiCommandContext["undo"];
  redo?: TuiCommandContext["redo"];
  contextTokens?: number;
  getContextLimit?: ReplRuntime["getContextLimit"];
  autoCompact?: ReplRuntime["autoCompact"];
  fetchModels?: ReplRuntime["fetchModels"];
  fetchProviderModels?: ReplRuntime["fetchProviderModels"];
  setSessionKey?: ReplRuntime["setSessionKey"];
  persistSessionKey?: ReplRuntime["persistSessionKey"];
  getSessionKey?: ReplRuntime["getSessionKey"];
  clearSessionKey?: ReplRuntime["clearSessionKey"];
  rememberModel?: ReplRuntime["rememberModel"];
  setProviderDefaultModel?: ReplRuntime["setProviderDefaultModel"];
  update?: ReplRuntime["update"];
  getAutoUpdate?: ReplRuntime["getAutoUpdate"];
  autoUpdateEnvOverride?: ReplRuntime["autoUpdateEnvOverride"];
  setAutoUpdate?: ReplRuntime["setAutoUpdate"];
}

function makeCommandContext(options: CommandContextOptions = {}) {
  const model = new TuiModel();
  const providerName = options.provider ?? "openai";
  const modelId = options.model ?? "m1";
  const infoCopy = {
    ...info,
    model: `${providerName}/${modelId}`,
    ...(options.effort ? { effort: options.effort } : {}),
  };
  let modeState: { mode: Mode } = { mode: "auto" };
  let changes: AgentChange[] = [];
  let sessions: SessionSummary[] = [];
  const calls = {
    models: [] as string[],
    efforts: [] as (Effort | undefined)[],
    allow: [] as boolean[],
    sandbox: [] as boolean[],
    finish: [] as number[],
    cleared: 0,
    written: [] as string[],
    modes: [] as Mode[],
  };
  const runtime: ReplRuntime = {
    cwd: "/work",
    provider: providerName,
    model: modelId,
    store: {
      list: async () => sessions,
      dir: "/tmp/sessions",
    } as unknown as SessionStore,
    secrets: [],
    session: { id: "current-session" } as unknown as SessionWriter,
    noSession: false,
    allowSensitive: false,
    bashSandbox: false,
    ...(options.effort ? { effort: options.effort } : {}),
    ...(options.getContextLimit ? { getContextLimit: options.getContextLimit } : {}),
    ...(options.autoCompact !== undefined ? { autoCompact: options.autoCompact } : {}),
    ...(options.listProviders ? { listProviders: options.listProviders } : {}),
    ...(options.switchProvider ? { switchProvider: options.switchProvider } : {}),
    ...(options.fetchModels ? { fetchModels: options.fetchModels } : {}),
    ...(options.fetchProviderModels ? { fetchProviderModels: options.fetchProviderModels } : {}),
    ...(options.setSessionKey ? { setSessionKey: options.setSessionKey } : {}),
    ...(options.persistSessionKey ? { persistSessionKey: options.persistSessionKey } : {}),
    ...(options.getSessionKey ? { getSessionKey: options.getSessionKey } : {}),
    ...(options.clearSessionKey ? { clearSessionKey: options.clearSessionKey } : {}),
    ...(options.rememberModel ? { rememberModel: options.rememberModel } : {}),
    ...(options.setProviderDefaultModel
      ? { setProviderDefaultModel: options.setProviderDefaultModel }
      : {}),
    ...(options.update ? { update: options.update } : {}),
    ...(options.getAutoUpdate ? { getAutoUpdate: options.getAutoUpdate } : {}),
    ...(options.autoUpdateEnvOverride
      ? { autoUpdateEnvOverride: options.autoUpdateEnvOverride }
      : {}),
    ...(options.setAutoUpdate ? { setAutoUpdate: options.setAutoUpdate } : {}),
  };
  const agent: TuiCommandAgent = {
    messages: [{ role: "user", content: "hi" }],
    getMode: () => modeState.mode,
    setMode: (next) => {
      modeState.mode = next;
      calls.modes.push(next);
    },
    setModel: (next) => calls.models.push(next),
    setEffort: (next) => calls.efforts.push(next),
    getChanges: () => changes,
    setAllowSensitive: (allow) => calls.allow.push(allow),
    setBashSandbox: (enabled) => calls.sandbox.push(enabled),
    estimateContextTokens: () => options.contextTokens ?? 0,
  };
  const ctx: TuiCommandContext = {
    agent,
    info: infoCopy,
    runtime,
    model,
    write: (data) => calls.written.push(data),
    finish: (code) => calls.finish.push(code),
    clearConversation: () => {
      calls.cleared++;
      model.clearConversation();
    },
    now: () => model.stats.startedAt + 1500,
    ...(options.usage ? { usage: options.usage } : {}),
    ...(options.onProviderChanged ? { onProviderChanged: options.onProviderChanged } : {}),
    ...(options.openProviderMenu ? { openProviderMenu: options.openProviderMenu } : {}),
    ...(options.openModelMenu ? { openModelMenu: options.openModelMenu } : {}),
    ...(options.openSessionMenu ? { openSessionMenu: options.openSessionMenu } : {}),
    ...(options.compactConversation ? { compactConversation: options.compactConversation } : {}),
    ...(options.undo ? { undo: options.undo } : {}),
  ...(options.redo ? { redo: options.redo } : {}),
  };
  return {
    ctx,
    model,
    info: infoCopy,
    runtime,
    calls,
    setChanges: (value: AgentChange[]) => {
      changes = value;
    },
    setSessions: (value: SessionSummary[]) => {
      sessions = value;
    },
    setMode: (value: Mode) => {
      modeState = { mode: value };
    },
  };
}

function lastNoticeLines(model: TuiModel): string[] {
  const last = model.items.at(-1);
  return last?.kind === "notice" ? last.lines : [];
}

function lastErrorMessage(model: TuiModel): string | undefined {
  const last = model.items.at(-1);
  return last?.kind === "error" ? last.message : undefined;
}

test("TuiModel normalizes grapheme clusters across split composing input", () => {
  const model = new TuiModel();
  const parser = new TuiInputParser();
  feed(model, parser, "ก");
  feed(model, parser, "\u0e33");
  expect(model.inputText()).toBe("กำ");
  expect(model.inputChars).toHaveLength(1);
  expect(model.cursor).toBe(1);
  feed(model, parser, "\x1b[D");
  expect(model.cursor).toBe(0);
  feed(model, parser, "\x1b[C");
  expect(model.cursor).toBe(1);
  const frame = renderTuiFrame(frameOptions(model, { width: 50, height: 20 }));
  expect(frame.cursorCol).toBe(4 + displayWidth("กำ"));
  feed(model, parser, "\x7f");
  expect(model.inputText()).toBe("");
  expect(model.cursor).toBe(0);

  feed(model, parser, "👨");
  feed(model, parser, "\u200d");
  feed(model, parser, "👩");
  expect(model.inputText()).toBe("👨‍👩");
  expect(model.inputChars).toHaveLength(1);
  expect(model.cursor).toBe(1);
  feed(model, parser, "\x1b[D\x1b[C");
  expect(model.cursor).toBe(1);
  feed(model, parser, "\x1b[3~");
  expect(model.inputText()).toBe("👨‍👩");
  feed(model, parser, "\x1b[D\x1b[3~");
  expect(model.inputText()).toBe("");
});

test("toggleTuiMode cycles auto/plan/ask and updates agent, header and notice", () => {
  const model = new TuiModel();
  const infoCopy = { ...info };
  const modeState: { mode: Mode } = { mode: "auto" };
  const agent = {
    getMode: () => modeState.mode,
    setMode: (next: Mode) => {
      modeState.mode = next;
    },
  };
  expect(toggleTuiMode({ agent, info: infoCopy, model })).toBe("plan");
  expect(modeState.mode).toBe("plan");
  expect(infoCopy.mode).toBe("plan");
  expect(model.items.at(-1)).toMatchObject({ kind: "notice", title: "Mode: plan" });
  expect(toggleTuiMode({ agent, info: infoCopy, model })).toBe("ask");
  expect(modeState.mode).toBe("ask");
  expect(infoCopy.mode).toBe("ask");
  expect(model.items.at(-1)).toMatchObject({ kind: "notice", title: "Mode: ask" });
  expect(lastNoticeLines(model).join("\n")).toContain("write, edit and bash ask for approval");
  expect(toggleTuiMode({ agent, info: infoCopy, model })).toBe("auto");
  expect(modeState.mode).toBe("auto");
  expect(infoCopy.mode).toBe("auto");
  expect(model.items.at(-1)).toMatchObject({ kind: "notice", title: "Mode: auto" });

  expect(setTuiMode({ agent, info: infoCopy, model }, "plan")).toBe("plan");
  expect(modeState.mode).toBe("plan");
  expect(infoCopy.mode).toBe("plan");
  expect(model.items.at(-1)).toMatchObject({ kind: "notice", title: "Mode: plan" });
  expect(setTuiMode({ agent, info: infoCopy, model }, "ask")).toBe("ask");
  expect(setTuiMode({ agent, info: infoCopy, model }, "auto")).toBe("auto");
  expect(modeState.mode).toBe("auto");
  expect(parseTuiModeArg("")).toBeUndefined();
  expect(parseTuiModeArg("PLAN")).toBe("plan");
  expect(parseTuiModeArg("ask")).toBe("ask");
  expect(parseTuiModeArg("auto")).toBe("auto");
  expect(parseTuiModeArg("other")).toBeNull();
});

test("UndoAbortGuard aborts in-flight undo on Ctrl-C/cleanup and resets after finish", () => {
  const guard = new UndoAbortGuard();
  const first = guard.begin();
  expect(first.aborted).toBe(false);
  expect(guard.handleKey("x", true)).toBe("skip");
  expect(first.aborted).toBe(false);
  expect(guard.handleKey("ctrl-c", false)).toBeNull();
  expect(first.aborted).toBe(false);
  expect(guard.handleKey("ctrl-c", true)).toBe("abort");
  expect(first.aborted).toBe(true);

  const second = guard.begin();
  guard.finish(first);
  expect(second.aborted).toBe(false);
  guard.cleanup();
  expect(second.aborted).toBe(true);

  const third = guard.begin();
  guard.finish(third);
  let aborted = false;
  third.addEventListener("abort", () => {
    aborted = true;
  });
  guard.cleanup();
  expect(aborted).toBe(false);
});

test("applyTurnEvent reduces streamed text, tool status, receipts and errors", () => {
  const model = new TuiModel();
  model.retryInfo = { attempt: 1, maxRetries: 1, delayMs: 10, reason: "HTTP 429", status: 429 };
  const state: { assistant?: Extract<TuiItem, { kind: "assistant" }> } = {};
  expect(applyTurnEvent(model, { type: "text", text: "Hel" }, state)).toBe("render");
  expect(model.retryInfo).toBeUndefined();
  expect(applyTurnEvent(model, { type: "text", text: "lo" }, state)).toBe("render");
  expect(state.assistant?.text).toBe("Hello");
  expect(model.items.filter((item) => item.kind === "assistant")).toHaveLength(1);

  model.retryInfo = { attempt: 1, maxRetries: 1, delayMs: 10, reason: "HTTP 503", status: 503 };
  expect(applyTurnEvent(model, { type: "tool_start", name: "grep", target: "alpha in src" }, state)).toBe(
    "immediate",
  );
  expect(model.activeTool).toEqual({ name: "grep", target: "alpha in src" });
  expect(model.activeToolCount).toBe(1);
  expect(model.retryInfo).toBeUndefined();
  expect(applyTurnEvent(model, { type: "text", text: "second" }, state)).toBe("render");
  expect(state.assistant?.text).toBe("second");
  expect(model.items.filter((item) => item.kind === "assistant")).toHaveLength(2);

  expect(
    applyTurnEvent(
      model,
      {
        type: "tool",
        display: { name: "grep", target: "alpha in src", detail: "2 matches", ok: true, durationMs: 5 },
      },
      state,
    ),
  ).toBe("render");
  expect(model.activeTool).toBeUndefined();
  expect(model.activeToolCount).toBe(0);
  expect(state.assistant).toBeUndefined();

  expect(
    applyTurnEvent(
      model,
      { type: "turn_end", durationMs: 100, tools: 1, usage: { inputTokens: 10, outputTokens: 3 }, steps: 2, text: "second" },
      state,
    ),
  ).toBe("render");
  expect(model.stats).toMatchObject({ turns: 1, inputTokens: 10, outputTokens: 3 });
  expect(model.items.at(-1)).toMatchObject({ kind: "receipt" });

  model.activeTool = { name: "stale", target: "x" };
  model.retryInfo = { attempt: 1, maxRetries: 1, delayMs: 10, reason: "HTTP 503", status: 503 };
  expect(applyTurnEvent(model, { type: "error", message: "boom" }, state)).toBe("render");
  expect(model.activeTool).toBeUndefined();
  expect(model.retryInfo).toBeUndefined();
  expect(model.items.at(-1)).toEqual({ kind: "error", message: "boom" });
});

test("runTuiCommand handles /model, /status, /diff, /sessions and /copy", async () => {
  const h = makeCommandContext();
  await runTuiCommand("/model", h.ctx);
  expect(h.model.items.at(-1)).toMatchObject({ kind: "notice", title: "Model" });
  expect(lastNoticeLines(h.model).join("\n")).toContain("current: openai/m1");
  let modelMenus = 0;
  const withMenu = makeCommandContext({ openModelMenu: () => modelMenus++ });
  await runTuiCommand("/model", withMenu.ctx);
  expect(modelMenus).toBe(1);
  expect(withMenu.model.items).toEqual([]);

  await runTuiCommand("/model openai/m2", h.ctx);
  expect(h.calls.models).toEqual(["m2"]);
  expect(h.runtime.model).toBe("m2");
  expect(h.info.model).toBe("openai/m2");
  expect(lastNoticeLines(h.model).join("\n")).toContain("model set to openai/m2 for this run");
  const direct = makeCommandContext();
  expect(setTuiModel(direct.ctx, "m3")).toBe("openai/m3");
  expect(direct.calls.models).toEqual(["m3"]);
  expect(direct.runtime.model).toBe("m3");
  const remembered: Array<[string, string]> = [];
  const memory = makeCommandContext({
    rememberModel: (provider, model) => remembered.push([provider, model]),
  });
  expect(setTuiModel(memory.ctx, "m4")).toBe("openai/m4");
  expect(remembered).toEqual([["openai", "m4"]]);

  await runTuiCommand("/model bad model", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /model [model id]");
  await runTuiCommand("/model openai/", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /model [model id]");
  expect(h.info.model).toBe("openai/m2");

  h.model.recordTurn({ inputTokens: 10, outputTokens: 4, cacheReadTokens: 2 });
  h.model.retryInfo = { attempt: 1, maxRetries: 2, delayMs: 50, reason: "HTTP 429", status: 429 };
  h.model.activeTool = { name: "grep", target: "alpha in src" };
  await runTuiCommand("/status", h.ctx);
  const status = lastNoticeLines(h.model).join("\n");
  expect(status).toContain("mode: auto (shift+tab cycles auto/plan/ask)");
  expect(status).toContain("model: openai/m2");
  expect(status).toContain("session: current-session");
  expect(status).toContain("messages: 1");
  expect(status).toContain("effort: off (provider default)");
  expect(status).toContain("usage: 1 turn · 10 in / 4 out · 2 cached · 1.5s elapsed");
  expect(status).toContain("sensitive paths: blocked (use /allow-sensitive)");
  expect(status).toContain("bash sandbox: off (use /sandbox on)");
  expect(status).toContain("retry: retry 1/2 in 50ms (HTTP 429 rate limited)");
  expect(status).toContain("running: grep alpha in src");

  h.setChanges([{ path: "src/a.ts", added: 2, removed: 1, tool: "edit" }]);
  await runTuiCommand("/diff", h.ctx);
  expect(lastNoticeLines(h.model)).toEqual(["src/a.ts  +2 -1"]);
  h.setChanges([]);
  await runTuiCommand("/diff", h.ctx);
  expect(lastNoticeLines(h.model)).toEqual(["No files changed in this session yet."]);

  h.setSessions([
    {
      id: "current-session",
      cwd: "/work",
      provider: "openai",
      model: "m1",
      created: "2026-12-24T00:00:00.000Z",
      messages: 3,
      updated: Date.UTC(2026, 11, 24, 10, 30),
    },
    {
      id: "other-session",
      cwd: "/other",
      provider: "anthropic",
      model: "claude",
      created: "2026-12-23T00:00:00.000Z",
      messages: 1,
      updated: Date.UTC(2026, 11, 23, 9, 0),
    },
  ]);
  await runTuiCommand("/sessions", h.ctx);
  const sessionsText = lastNoticeLines(h.model).join("\n");
  expect(sessionsText).toContain("* current-session  openai/m1  3 msgs");
  expect(sessionsText).toContain("  other-session  anthropic/claude  1 msg");
  h.setSessions([]);
  await runTuiCommand("/sessions", h.ctx);
  expect(lastNoticeLines(h.model)).toEqual(["No saved sessions yet."]);

  h.model.pushItem({ kind: "assistant", text: "answer!" });
  await runTuiCommand("/copy", h.ctx);
  expect(h.calls.written).toEqual([osc52Copy("answer!")]);
  expect(h.model.items.at(-1)).toMatchObject({ kind: "notice", title: "Clipboard" });

  const empty = makeCommandContext();
  await runTuiCommand("/copy", empty.ctx);
  expect(lastErrorMessage(empty.model)).toBe("no assistant answer to copy yet");
});

test("runTuiCommand validates security toggles, clear, help, exit and unknown commands", async () => {
  const h = makeCommandContext();
  await runTuiCommand("/allow-sensitive", h.ctx);
  expect(h.runtime.allowSensitive).toBe(true);
  expect(h.calls.allow).toEqual([true]);
  await runTuiCommand("/allow-sensitive off", h.ctx);
  expect(h.runtime.allowSensitive).toBe(false);
  expect(h.calls.allow).toEqual([true, false]);
  await runTuiCommand("/allow-sensitive maybe", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /allow-sensitive [on|off]");
  expect(h.runtime.allowSensitive).toBe(false);
  expect(h.calls.allow).toEqual([true, false]);

  await runTuiCommand("/sandbox", h.ctx);
  expect(h.runtime.bashSandbox).toBe(true);
  expect(h.calls.sandbox).toEqual([true]);
  await runTuiCommand("/sandbox maybe", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /sandbox [on|off]");
  expect(h.runtime.bashSandbox).toBe(true);
  expect(h.calls.sandbox).toEqual([true]);
  await runTuiCommand("/sandbox off", h.ctx);
  expect(h.runtime.bashSandbox).toBe(false);
  expect(h.calls.sandbox).toEqual([true, false]);

  await runTuiCommand("/mode", h.ctx);
  expect(h.model.items.at(-1)).toMatchObject({ kind: "notice", title: "Mode: auto" });
  expect(lastNoticeLines(h.model).join("\n")).toContain("use /mode auto, /mode plan or /mode ask");
  await runTuiCommand("/mode plan", h.ctx);
  expect(h.calls.modes).toEqual(["plan"]);
  expect(h.info.mode).toBe("plan");
  expect(lastNoticeLines(h.model).join("\n")).toContain("plan is read-only");
  await runTuiCommand("/mode ask", h.ctx);
  expect(h.calls.modes).toEqual(["plan", "ask"]);
  expect(h.info.mode).toBe("ask");
  expect(lastNoticeLines(h.model).join("\n")).toContain("ask mode");
  await runTuiCommand("/mode AUTO", h.ctx);
  expect(h.calls.modes).toEqual(["plan", "ask", "auto"]);
  expect(h.info.mode).toBe("auto");
  await runTuiCommand("/mode other", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /mode [auto|plan|ask]");
  expect(h.calls.modes).toEqual(["plan", "ask", "auto"]);

  await runTuiCommand("/clear", h.ctx);
  expect(h.calls.cleared).toBe(1);
  expect(h.model.items).toEqual([]);

  await runTuiCommand("/help", h.ctx);
  expect(h.model.items.at(-1)).toMatchObject({ kind: "notice", title: "Commands" });
  expect(lastNoticeLines(h.model).join("\n")).toContain("shift+tab");
  expect(lastNoticeLines(h.model).join("\n")).toContain("/sandbox");

  await runTuiCommand("/exit", h.ctx);
  await runTuiCommand("/quit", h.ctx);
  expect(h.calls.finish).toEqual([0, 0]);
  await runTuiCommand("/nope", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("unknown command: /nope (try /help)");
  await runTuiCommand("/theme pink-night", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("unknown command: /theme (try /help)");
});

test("renderTuiFrame displays effort and compact provider usage in the header", () => {
  const model = new TuiModel();
  const frame = renderTuiFrame(
    frameOptions(model, {
      width: 100,
      height: 24,
      info: { ...info, effort: "high", usage: "Go 5h 2% · 7d 38% · 30d 55%" },
    }),
  );
  expect(frame.lines[1]).toContain("effort high");
  expect(frame.lines[2]).toContain("Go 5h 2% · 7d 38% · 30d 55%");
  expect(frame.lines[23]).toContain("effort high");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(100);
  const narrow = renderTuiFrame(
    frameOptions(model, {
      width: 30,
      height: 24,
      info: { ...info, effort: "medium", usage: "Go 5h 2% · 7d 38% · 30d 55%" },
    }),
  );
  for (const line of narrow.lines) expect(displayWidth(line)).toBeLessThanOrEqual(30);
});

test("runTuiCommand handles /effort and validates values", async () => {
  const h = makeCommandContext();
  await runTuiCommand("/effort", h.ctx);
  expect(h.model.items.at(-1)).toMatchObject({ kind: "notice", title: "Effort" });
  expect(lastNoticeLines(h.model).join("\n")).toContain("current: off (provider default)");

  await runTuiCommand("/effort high", h.ctx);
  expect(h.runtime.effort).toBe("high");
  expect(h.info.effort).toBe("high");
  expect(h.calls.efforts).toEqual(["high"]);
  expect(lastNoticeLines(h.model).join("\n")).toContain("effort set to high for this run");

  await runTuiCommand("/effort off", h.ctx);
  expect(h.runtime.effort).toBeUndefined();
  expect(h.info.effort).toBeUndefined();
  expect(h.calls.efforts).toEqual(["high", undefined]);

  await runTuiCommand("/effort bogus", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /effort [low|medium|high|off]");
  await runTuiCommand("/effort low high", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /effort [low|medium|high|off]");
  expect(h.calls.efforts).toEqual(["high", undefined]);
});

test("runTuiCommand lists and switches /provider", async () => {
  const switches: Array<{ name: string; model?: string }> = [];
  const providerChanges: string[] = [];
  const h = makeCommandContext({
    listProviders: () => [
      { name: "openai", protocol: "openai", defaultModel: "gpt", available: true, custom: false },
      { name: "anthropic", protocol: "anthropic", defaultModel: "claude", available: false, custom: false },
      {
        name: "acme",
        protocol: "openai",
        defaultModel: "acme-1",
        available: true,
        custom: true,
      },
    ],
    switchProvider: async (name, model) => {
      switches.push({ name, ...(model !== undefined ? { model } : {}) });
      if (name === "bad") throw new Error("missing ACME_KEY for provider \"bad\"");
      return { provider: name, model: model ?? "default-model" };
    },
    onProviderChanged: (provider) => providerChanges.push(provider),
  });
  await runTuiCommand("/provider", h.ctx);
  const list = lastNoticeLines(h.model).join("\n");
  expect(list).toContain("* openai  gpt");
  expect(list).toContain("acme  acme-1");
  expect(list).not.toContain("anthropic");

  await runTuiCommand("/provider acme acme-2", h.ctx);
  expect(switches).toEqual([{ name: "acme", model: "acme-2" }]);
  expect(h.runtime.provider).toBe("acme");
  expect(h.runtime.model).toBe("acme-2");
  expect(h.info.model).toBe("acme/acme-2");
  expect(h.calls.models).toEqual(["acme-2"]);
  expect(providerChanges).toEqual(["acme"]);
  expect(lastNoticeLines(h.model).join("\n")).toContain("switched to acme/acme-2");

  await runTuiCommand("/provider bad", h.ctx);
  expect(lastErrorMessage(h.model)).toContain("missing ACME_KEY");
  expect(h.runtime.provider).toBe("acme");
  expect(providerChanges).toEqual(["acme"]);

  await runTuiCommand("/provider a b c", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /provider <name> [model]");

  const noSwitch = makeCommandContext();
  await runTuiCommand("/provider", noSwitch.ctx);
  expect(lastErrorMessage(noSwitch.model)).toBe("provider switching is not available");
  await runTuiCommand("/provider openai", noSwitch.ctx);
  expect(lastErrorMessage(noSwitch.model)).toBe("provider switching is not available");
});

test("runTuiCommand opens the provider menu and supports /provider add", async () => {
  const opened: Array<boolean | undefined> = [];
  const h = makeCommandContext({
    openProviderMenu: (startInForm) => opened.push(startInForm),
  });
  await runTuiCommand("/provider", h.ctx);
  await runTuiCommand("/provider add", h.ctx);
  expect(opened).toEqual([false, true]);

  const noMenu = makeCommandContext();
  await runTuiCommand("/provider add", noMenu.ctx);
  expect(lastErrorMessage(noMenu.model)).toBe("adding providers is not available");
});

test("renderTuiFrame displays provider menu panel, hint and focuses long menu windows", () => {
  const model = new TuiModel();
  const lines = ["┌─ Providers ─┐", "│ > + Add provider │", "└─────────┘"];
  const frame = renderTuiFrame(
    frameOptions(model, {
      width: 80,
      height: 24,
      menu: { lines, hint: "up/down move · enter select · esc close", focus: 1 },
    }),
  );
  expect(frame.lines[3]).toContain("Providers");
  expect(frame.lines.join("\n")).toContain("> + Add provider");
  expect(frame.lines[21]).toContain("provider menu");
  expect(frame.lines[23]).toContain("up/down move · enter select · esc close");
  expect(frame.cursorVisible).toBe(false);

  const longLines = Array.from({ length: 30 }, (_, index) => `menu-line-${index + 1}`);
  const scrolled = renderTuiFrame(
    frameOptions(model, {
      width: 60,
      height: 20,
      menu: { lines: longLines, hint: "menu hint", focus: 20 },
    }),
  );
  const text = scrolled.lines.join("\n");
  expect(text).toContain("menu-line-21");
  expect(text).not.toContain("menu-line-1\n");
  expect(text).toContain("menu hint");
  for (const line of scrolled.lines) expect(displayWidth(line)).toBeLessThanOrEqual(60);
});

test("switchProviderFromMenu supports provider named add and keeps menu open on failure", async () => {
  const switched: Array<{ name: string; model?: string }> = [];
  const h = makeCommandContext({
    switchProvider: async (name, model) => {
      switched.push({ name, ...(model !== undefined ? { model } : {}) });
      if (name === "add") return { provider: "add", model: "add-model" };
      return { provider: name, model: model ?? "default-model" };
    },
  });
  const menu = new ProviderMenu();
  expect(await switchProviderFromMenu(menu, h.ctx, "add")).toBe(true);
  expect(switched).toEqual([{ name: "add" }]);
  expect(h.runtime.provider).toBe("add");
  expect(h.info.model).toBe("add/add-model");
  expect(h.model.items.at(-1)).toMatchObject({ kind: "notice", title: "Provider" });

  const failed = makeCommandContext({
    switchProvider: async (name) => {
      throw new Error(`no model selected for provider "${name}"; pass --model or use /provider ${name} <model>`);
    },
  });
  const keepOpen = new ProviderMenu();
  expect(await switchProviderFromMenu(keepOpen, failed.ctx, "local")).toBe(false);
  expect(keepOpen.mode).toBe("list");
  expect(keepOpen.error).toBe('provider "local" needs a model: use /provider local <model>');
  expect(failed.runtime.provider).toBe("openai");
  expect(failed.model.items.some((item) => item.kind === "error")).toBe(false);

  const keyKeep = new ProviderMenu();
  keyKeep.mode = "key";
  expect(await switchProviderFromMenu(keyKeep, failed.ctx, "local")).toBe(false);
  expect(keyKeep.error).toBe(
    'provider "local" needs a model: enter it in the Model field and press Enter',
  );
  switched.length = 0;
  expect(await switchProviderFromMenu(menu, h.ctx, "add", "explicit-model")).toBe(true);
  expect(switched).toEqual([{ name: "add", model: "explicit-model" }]);
});

test("connects the model field through switchProvider and setup blocks turns", async () => {
  const switched: Array<{ name: string; model?: string }> = [];
  const h = makeCommandContext({
    setSessionKey: () => {},
    switchProvider: async (name, model) => {
      switched.push({ name, ...(model ? { model } : {}) });
      return { provider: name, model: model ?? "claude-sonnet-4-5" };
    },
  });
  const menu = new ProviderMenu();
  expect(
    await connectProviderFromMenu(menu, h.ctx, {
      name: "anthropic",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      apiKey: "sk-ant-session",
      model: "claude-custom",
    }),
  ).toBe("connected");
  expect(switched).toEqual([{ name: "anthropic", model: "claude-custom" }]);
  expect(h.runtime.model).toBe("claude-custom");
  expect(setupBlocksTurn(true, "")).toBe(true);
  expect(setupBlocksTurn(false, "")).toBe(true);
  expect(setupBlocksTurn(false, "   ")).toBe(true);
  expect(setupBlocksTurn(false, "openai")).toBe(false);
  expect(setupBlockedMessage(true)).toBe(
    "no provider connected · run /provider or press enter to connect",
  );
  expect(setupBlockedMessage(false)).toBe("no provider connected · use /provider to choose one");
  expect(modelFetchCancelAction("ctrl-c")).toBe("close");
  expect(modelFetchCancelAction("esc")).toBe("cancel");
  expect(modelFetchCancelAction("down")).toBeNull();
  expect(cancelClosesProviderMenu("picker", 0, "cancel")).toBe(true);
  expect(cancelClosesProviderMenu("picker", 3, "cancel")).toBe(false);
  expect(cancelClosesProviderMenu("form", 0, "cancel")).toBe(false);
  expect(cancelClosesProviderMenu("picker", 3, "close")).toBe(true);
  expect(cancelClosesProviderMenu("picker", 3, "exit")).toBe(false);
});

test("connectProviderFromMenu stores the key in memory and switches provider", async () => {
  const keys: Array<{ env: string; key: string }> = [];
  const switched: string[] = [];
  const h = makeCommandContext({
    listProviders: () => [
      { name: "anthropic", protocol: "anthropic", defaultModel: "claude", available: false, custom: false, apiKeyEnv: "ANTHROPIC_API_KEY" },
    ],
    setSessionKey: (env, key) => keys.push({ env, key }),
    switchProvider: async (name) => {
      switched.push(name);
      return { provider: name, model: "claude-sonnet-4-5" };
    },
  });
  const menu = new ProviderMenu();
  const request = { name: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", apiKey: "sk-ant-session" };
  expect(await connectProviderFromMenu(menu, h.ctx, request)).toBe("connected");
  expect(keys).toEqual([{ env: "ANTHROPIC_API_KEY", key: "sk-ant-session" }]);
  expect(switched).toEqual(["anthropic"]);
  expect(menu.keyInput).toBe("");
  expect(menu.pendingProvider).toBeUndefined();
  expect(h.runtime.provider).toBe("anthropic");
  expect(h.runtime.model).toBe("claude-sonnet-4-5");
  expect(h.info.model).toBe("anthropic/claude-sonnet-4-5");
  const notice = lastNoticeLines(h.model).join("\n");
  expect(notice).toContain("connected to anthropic/claude-sonnet-4-5");
  expect(notice).toContain("ANTHROPIC_API_KEY kept in memory for this session only");
  expect(h.model.items.some((item) => item.kind === "error")).toBe(false);

  const badKey = makeCommandContext({
    setSessionKey: () => {
      throw new Error("invalid API key environment variable name");
    },
    switchProvider: async () => {
      throw new Error("should not switch");
    },
  });
  const badKeyMenu = new ProviderMenu();
  expect(await connectProviderFromMenu(badKeyMenu, badKey.ctx, request)).toBe("error");
  expect(badKeyMenu.error).toBe("invalid API key environment variable name");
  expect(badKeyMenu.error).not.toContain("sk-ant-session");

  const cleared: string[] = [];
  const switchFailed = makeCommandContext({
    setSessionKey: () => {},
    clearSessionKey: (env) => cleared.push(env),
    switchProvider: async (name) => {
      throw new Error(`no model selected for provider "${name}"; pass --model`);
    },
  });
  const switchMenu = new ProviderMenu();
  expect(await connectProviderFromMenu(switchMenu, switchFailed.ctx, request)).toBe("error");
  expect(cleared).toEqual(["ANTHROPIC_API_KEY"]);
  expect(switchMenu.error).toBe(
    'provider "anthropic" needs a model: use /provider anthropic <model>',
  );
  expect(switchFailed.model.items.some((item) => item.kind === "error")).toBe(false);

  const unavailable = makeCommandContext({
    setSessionKey: () => {},
  });
  const unavailableMenu = new ProviderMenu();
  expect(await connectProviderFromMenu(unavailableMenu, unavailable.ctx, request)).toBe(
    "unavailable",
  );
  expect(unavailableMenu.error).toBe("connecting providers is not available");

  const replaced = new Map<string, string>([["ANTHROPIC_API_KEY", "sk-ant-old"]]);
  const calls: Array<[string, string, string?]> = [];
  const restore = makeCommandContext({
    getSessionKey: (env) => replaced.get(env),
    setSessionKey: (env, key) => {
      calls.push(["set", env, key]);
      replaced.set(env, key);
    },
    clearSessionKey: (env) => {
      calls.push(["clear", env]);
      replaced.delete(env);
    },
    switchProvider: async () => {
      throw new Error("switch failed");
    },
  });
  const restoreMenu = new ProviderMenu();
  expect(
    await connectProviderFromMenu(restoreMenu, restore.ctx, {
      ...request,
      apiKey: "sk-ant-new",
    }),
  ).toBe("error");
  expect(calls).toEqual([
    ["set", "ANTHROPIC_API_KEY", "sk-ant-new"],
    ["set", "ANTHROPIC_API_KEY", "sk-ant-old"],
  ]);
  expect(replaced.get("ANTHROPIC_API_KEY")).toBe("sk-ant-old");
});

test("connectProviderFromMenu persists to keychain only after the switch succeeds", async () => {
  const order: string[] = [];
  let failSwitch = true;
  const h = makeCommandContext({
    setSessionKey: (env, key) => order.push(`set:${env}:${key}`),
    clearSessionKey: (env) => order.push(`clear:${env}`),
    persistSessionKey: (env) => order.push(`persist:${env}`),
    switchProvider: async (name) => {
      order.push(`switch:${name}`);
      if (failSwitch) throw new Error("switch failed");
      return { provider: name, model: "claude-sonnet-4-5" };
    },
  });
  const menu = new ProviderMenu();
  const request = { name: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", apiKey: "sk-new" };
  expect(await connectProviderFromMenu(menu, h.ctx, request)).toBe("error");
  expect(order).toEqual([
    "set:ANTHROPIC_API_KEY:sk-new",
    "switch:anthropic",
    "clear:ANTHROPIC_API_KEY",
  ]);
  expect(menu.error).toBe("switch failed");

  order.length = 0;
  failSwitch = false;
  expect(await connectProviderFromMenu(menu, h.ctx, request)).toBe("connected");
  expect(order).toEqual([
    "set:ANTHROPIC_API_KEY:sk-new",
    "switch:anthropic",
    "persist:ANTHROPIC_API_KEY",
  ]);
  expect(lastNoticeLines(h.model).join("\n")).toContain("saved to OS keychain");

  const keys = new Map<string, string>([["ANTHROPIC_API_KEY", "sk-old"]]);
  const calls: string[] = [];
  const replacement = makeCommandContext({
    getSessionKey: (env) => keys.get(env),
    setSessionKey: (env, key) => {
      calls.push(`set:${key}`);
      keys.set(env, key);
    },
    clearSessionKey: (env) => {
      calls.push("clear");
      keys.delete(env);
    },
    persistSessionKey: (env) => calls.push(`persist:${keys.get(env)}`),
    switchProvider: async () => {
      throw new Error("replacement failed");
    },
  });
  expect(
    await connectProviderFromMenu(new ProviderMenu(), replacement.ctx, {
      ...request,
      apiKey: "sk-new",
    }),
  ).toBe("error");
  expect(calls).toEqual(["set:sk-new", "set:sk-old"]);
  expect(keys.get("ANTHROPIC_API_KEY")).toBe("sk-old");

  const restoreFailure = makeCommandContext({
    getSessionKey: () => "sk-old",
    setSessionKey: (_env, key) => {
      if (key === "sk-old") throw new Error("restore failed");
    },
    persistSessionKey: () => {
      throw new Error("must not persist");
    },
    switchProvider: async () => {
      throw new Error("switch failed");
    },
  });
  const failureMenu = new ProviderMenu();
  expect(
    await connectProviderFromMenu(failureMenu, restoreFailure.ctx, {
      ...request,
      apiKey: "sk-new",
    }),
  ).toBe("error");
  expect(failureMenu.error).toBe("switch failed");

  const persistFailed = makeCommandContext({
    setSessionKey: () => {},
    persistSessionKey: () => {
      throw new Error("keychain locked");
    },
    switchProvider: async (name) => ({ provider: name, model: "claude-sonnet-4-5" }),
  });
  expect(
    await connectProviderFromMenu(new ProviderMenu(), persistFailed.ctx, request),
  ).toBe("connected");
  const persistNotice = persistFailed.model.items.find((item) => item.kind === "notice");
  expect(persistNotice?.kind === "notice" ? persistNotice.lines.join("\n") : "").toContain(
    "kept in memory for this session only",
  );
  expect(
    persistFailed.model.items.some(
      (item) =>
        item.kind === "error" &&
        item.message.includes("was not saved to OS keychain: keychain locked"),
    ),
  ).toBe(true);
});

test("fetchProviderModelsForMenu loads picker models and handles errors and aborts", async () => {
  const h = makeCommandContext({
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    fetchProviderModels: async (providerName) => {
      expect(providerName).toBe("opencode-go");
      return { models: ["deepseek-v4.1-flash", "kimi-k3", "qwen3.8-max"], total: 32, truncated: true };
    },
  });
  const menu = new ProviderMenu("picker", {
    currentModel: "deepseek-v4.1-flash",
    providerName: "opencode-go",
  });
  expect(menu.modelLoading).toBe(true);
  expect(await fetchProviderModelsForMenu(menu, h.ctx, "opencode-go")).toBe("loaded");
  expect(menu.mode).toBe("picker");
  expect(menu.modelLoading).toBe(false);
  expect(menu.models).toEqual(["deepseek-v4.1-flash", "kimi-k3", "qwen3.8-max"]);
  expect(menu.modelTotal).toBe(32);
  expect(menu.modelTruncated).toBe(true);
  expect(menu.modelSelected).toBe(0);
  expect(menu.handleKey({ name: "down" }, [], "opencode-go")).toBeNull();
  expect(menu.handleKey({ name: "enter" }, [], "opencode-go")).toEqual({
    action: "set-model",
    model: "kimi-k3",
  });

  const failing = makeCommandContext({
    fetchProviderModels: async () => {
      throw new Error("model list endpoint not found (404)");
    },
  });
  const failMenu = new ProviderMenu("picker", { currentModel: "m1", providerName: "openai" });
  expect(await fetchProviderModelsForMenu(failMenu, failing.ctx, "openai")).toBe("error");
  expect(failMenu.mode).toBe("picker");
  expect(failMenu.modelLoading).toBe(false);
  expect(failMenu.error).toContain("404");

  const unavailable = makeCommandContext();
  const noFetch = new ProviderMenu("picker", { currentModel: "m1", providerName: "openai" });
  expect(await fetchProviderModelsForMenu(noFetch, unavailable.ctx, "openai")).toBe("unavailable");
  expect(noFetch.error).toBe("fetching models is not available");
  expect(noFetch.modelLoading).toBe(false);

  const preAborted = new AbortController();
  preAborted.abort();
  const preMenu = new ProviderMenu("picker", { currentModel: "m1", providerName: "openai" });
  expect(
    await fetchProviderModelsForMenu(preMenu, h.ctx, "opencode-go", preAborted.signal),
  ).toBe("aborted");
  expect(preMenu.modelLoading).toBe(false);

  const controller = new AbortController();
  let resolveFetch: ((result: { models: string[]; total: number; truncated: boolean }) => void) | undefined;
  const pending = makeCommandContext({
    fetchProviderModels: (_name, signal) => {
      expect(signal).toBe(controller.signal);
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    },
  });
  const abortMenu = new ProviderMenu("picker", { currentModel: "m1", providerName: "openai" });
  const promise = fetchProviderModelsForMenu(abortMenu, pending.ctx, "openai", controller.signal);
  expect(abortMenu.modelLoading).toBe(true);
  controller.abort();
  resolveFetch?.({ models: ["late"], total: 1, truncated: false });
  expect(await promise).toBe("aborted");
  expect(abortMenu.modelLoading).toBe(false);
  expect(abortMenu.mode).toBe("picker");
});

test("fetchProviderModelsForMenu forwards refresh and metadata", async () => {
  const seen: Array<{ name: string; options?: { refresh?: boolean } }> = [];
  const h = makeCommandContext({
    provider: "opencode-go",
    model: "m1",
    fetchProviderModels: async (name, _signal, options) => {
      seen.push({ name, ...(options ? { options } : {}) });
      return {
        models: ["m1", "m2"],
        total: 2,
        truncated: false,
        metadata: { m1: { name: "Model One", contextLimit: 128000 } },
      };
    },
  });
  const menu = new ProviderMenu("picker", { currentModel: "m1", providerName: "opencode-go" });
  expect(
    await fetchProviderModelsForMenu(menu, h.ctx, "opencode-go", undefined, { refresh: true }),
  ).toBe("loaded");
  expect(seen).toEqual([{ name: "opencode-go", options: { refresh: true } }]);
  expect(menu.modelMetadata.m1?.name).toBe("Model One");
  expect(menu.modelMetadata.m1?.contextLimit).toBe(128000);
});

test("fetchModelsFromMenu loads picker state, handles errors and aborts", async () => {
  const request = {
    name: "acme",
    protocol: "openai" as const,
    baseUrl: "https://api.acme.test/v1",
    apiKeyEnv: "ACME_KEY",
  };
  const h = makeCommandContext({
    fetchModels: async () => ({ models: ["m1", "m2"], total: 250, truncated: true }),
  });
  const menu = new ProviderMenu("form");
  expect(await fetchModelsFromMenu(menu, h.ctx, request)).toBe("loaded");
  expect(menu.mode).toBe("models");
  expect(menu.models).toEqual(["m1", "m2"]);
  expect(menu.modelTotal).toBe(250);
  expect(menu.modelTruncated).toBe(true);
  expect(menu.modelLoading).toBe(false);

  const failing = makeCommandContext({
    fetchModels: async () => {
      throw new Error("model list rejected the API key (401)");
    },
  });
  const failMenu = new ProviderMenu("form");
  expect(await fetchModelsFromMenu(failMenu, failing.ctx, request)).toBe("error");
  expect(failMenu.mode).toBe("form");
  expect(failMenu.error).toContain("401");
  expect(failMenu.modelLoading).toBe(false);

  const unavailable = makeCommandContext();
  const noFetch = new ProviderMenu("form");
  expect(await fetchModelsFromMenu(noFetch, unavailable.ctx, request)).toBe("unavailable");
  expect(noFetch.error).toBe("fetching models is not available");

  const controller = new AbortController();
  controller.abort();
  const aborting = makeCommandContext({
    fetchModels: async (_request, signal) => {
      expect(signal).toBe(controller.signal);
      throw new Error("model list request aborted");
    },
  });
  const abortMenu = new ProviderMenu("form");
  expect(await fetchModelsFromMenu(abortMenu, aborting.ctx, request, controller.signal)).toBe(
    "aborted",
  );
  expect(abortMenu.mode).toBe("form");
  expect(abortMenu.modelLoading).toBe(false);
  expect(abortMenu.error).toBeUndefined();
});

test("renderTuiFrame keeps model picker count visible for deep selections on short terminals", () => {
  const menu = new ProviderMenu("form");
  const models = Array.from({ length: 200 }, (_, index) => `model-${String(index + 1).padStart(3, "0")}`);
  menu.form.defaultModel = models[199]!;
  menu.setModels(models, 250, true);
  expect(menu.modelSelected).toBe(199);
  const panel = menu.renderPanel(70, plain, [], "openai");
  const frame = renderTuiFrame(
    frameOptions(new TuiModel(), {
      width: 70,
      height: 12,
      menu: {
        lines: panel.lines,
        hint: panel.hint,
        focus: panel.focus,
        ...(panel.errorLine !== undefined ? { errorLine: panel.errorLine } : {}),
      },
    }),
  );
  const text = frame.lines.join("\n");
  expect(text).toContain("model-200");
  expect(frame.lines[11]).toContain("showing 200 of 250 models");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(70);

  const picker = new ProviderMenu("picker", {
    currentModel: "current-model",
    providerName: "opencode-go",
  });
  picker.setPickerModels(models, 250, true);
  picker.handleKey({ name: "end" }, [], "opencode-go");
  expect(picker.modelSelected).toBe(199);
  const pickerPanel = picker.renderPanel(70, plain, [], "opencode-go");
  const pickerFrame = renderTuiFrame(
    frameOptions(new TuiModel(), {
      width: 70,
      height: 12,
      menu: {
        lines: pickerPanel.lines,
        hint: pickerPanel.hint,
        focus: pickerPanel.focus,
        ...(pickerPanel.errorLine !== undefined ? { errorLine: pickerPanel.errorLine } : {}),
      },
    }),
  );
  expect(pickerFrame.lines[11]).toContain("* current-model");
  expect(pickerFrame.lines[11]).toContain("200/250");
  expect(pickerFrame.lines[11]).toContain("S save");
  expect(pickerFrame.lines[11]).toContain("r refresh");
  expect(pickerFrame.lines[11]).toContain("esc");
  expect(pickerFrame.lines.join("\n")).toContain("> model-200");
  for (const line of pickerFrame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(70);

  const longModel = new ProviderMenu("picker", {
    currentModel: "deepseek-v4.1-flash",
    providerName: "opencode-go",
  });
  longModel.setPickerModels(models, 250, true);
  const longPanel = longModel.renderPanel(70, plain, [], "opencode-go");
  const longFrame = renderTuiFrame(
    frameOptions(new TuiModel(), {
      width: 70,
      height: 12,
      menu: { lines: longPanel.lines, hint: longPanel.hint, focus: longPanel.focus },
    }),
  );
  expect(longFrame.lines[11]).toContain("S save");
  expect(longFrame.lines[11]).toContain("r refresh");
  expect(longFrame.lines[11]).toContain("esc");
  expect(longFrame.lines[11]).toContain("200/250");
});

test("renderTuiFrame keeps menu validation errors visible on short terminals", () => {
  const menu = new ProviderMenu("form");
  menu.form.name = "acme";
  menu.form.baseUrl = "https://api.acme.test/v1";
  menu.field = 6;
  menu.setError('provider "acme" already exists in providers.json');
  const panel = menu.renderPanel(70, plain, [], "openai");
  expect(panel.errorLine).toBeDefined();
  for (const height of [10, 12, 14]) {
    const frame = renderTuiFrame(
      frameOptions(new TuiModel(), {
        width: 70,
        height,
        menu: {
          lines: panel.lines,
          hint: panel.hint,
          focus: panel.focus,
          errorLine: panel.errorLine,
        },
      }),
    );
    const text = frame.lines.join("\n");
    expect(text).toContain("already exists in providers.json");
    for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(70);
  }
});

test("runTuiCommand shows context usage, compact command and sessions overlay", async () => {
  const h = makeCommandContext({
    contextTokens: 1234,
    getContextLimit: () => 100_000,
    compactConversation: async () => ({ before: 1000, after: 200, summarized: 4, kept: 2 }),
  });
  await runTuiCommand("/status", h.ctx);
  const status = lastNoticeLines(h.model).join("\n");
  expect(status).toContain("context: ~1,234 tokens / 100K (1%)");
  await runTuiCommand("/compact", h.ctx);
  const compact = lastNoticeLines(h.model).join("\n");
  expect(compact).toContain("summarized 4 older messages · kept 2");
  expect(compact).toContain("context: ~1,000 tokens / 100K (1%) -> ~200 tokens / 100K (0%)");
  const noCompact = makeCommandContext();
  await runTuiCommand("/compact", noCompact.ctx);
  expect(lastErrorMessage(noCompact.model)).toBe("compacting is not available");
  const failing = makeCommandContext({
    compactConversation: async () => {
      throw new Error("summary failed");
    },
  });
  await runTuiCommand("/compact", failing.ctx);
  expect(lastErrorMessage(failing.model)).toBe("compact failed: summary failed");

  let opened = 0;
  let openedQuery: string | undefined;
  const overlay = makeCommandContext({
    openSessionMenu: (query) => {
      opened++;
      openedQuery = query;
    },
  });
  await runTuiCommand("/sessions", overlay.ctx);
  expect(opened).toBe(1);
  expect(openedQuery).toBeUndefined();
  await runTuiCommand("/sessions my session", overlay.ctx);
  expect(opened).toBe(2);
  expect(openedQuery).toBe("my session");
  expect(overlay.model.items).toEqual([]);
});

test("applySessionResume obeys --no-session and attaches persisted sessions otherwise", async () => {
  const loaded = {
    meta: {
      id: "old-id",
      cwd: "/work",
      provider: "openai",
      model: "m",
      created: "2026-01-01T00:00:00.000Z",
    },
    messages: [{ role: "user" as const, content: "old prompt" }],
  };
  const make = (noSession: boolean, found: typeof loaded | undefined = loaded) => {
    const calls: Array<[string, string | undefined]> = [];
    const runtime: { session?: SessionWriter } = { session: { id: "current" } as unknown as SessionWriter };
    const agent = {
      loadMessages: (messages: readonly unknown[]) => {
        calls.push(["load", String(messages.length)]);
      },
      setSession: (session?: SessionWriter) => {
        calls.push(["setSession", session?.id]);
      },
      setSessionId: (id?: string) => {
        calls.push(["setSessionId", id]);
      },
    };
    const store = {
      load: async (id: string) => (found && id === found.meta.id ? found : undefined),
      attach: (id: string) => ({ id } as SessionWriter),
    };
    return { calls, runtime, agent, store, noSession };
  };

  const noSession = make(true);
  const result = await applySessionResume({
    id: "old-id",
    secrets: [],
    noSession: true,
    store: noSession.store,
    agent: noSession.agent,
    runtime: noSession.runtime,
  });
  expect(result.messages).toEqual(loaded.messages);
  expect(noSession.calls.map(([name]) => name)).toEqual(["load", "setSession", "setSessionId"]);
  expect(noSession.calls[1]?.[1]).toBeUndefined();
  expect(noSession.calls[2]?.[1]).toMatch(/^ses_[0-9a-f]{24}$/);
  expect(noSession.runtime.session).toBeUndefined();

  const persisted = make(false);
  await applySessionResume({
    id: "old-id",
    secrets: [],
    noSession: false,
    store: persisted.store,
    agent: persisted.agent,
    runtime: persisted.runtime,
  });
  expect(persisted.calls).toEqual([
    ["load", "1"],
    ["setSession", "old-id"],
    ["setSessionId", "ses_oldid"],
  ]);
  expect(persisted.runtime.session).toMatchObject({ id: "old-id" });

  await expect(
    applySessionResume({
      id: "missing",
      secrets: [],
      noSession: false,
      store: make(false, undefined).store,
      agent: make(false).agent,
      runtime: {},
    }),
  ).rejects.toThrow("session not found");
});

test("TUI commands are unique and /help lists /compact once", async () => {
  const names = TUI_COMMANDS.map((command) => command.name);
  expect(new Set(names).size).toBe(names.length);
  expect(TUI_COMMANDS.filter((command) => command.name === "/compact")).toHaveLength(1);
  expect(TUI_COMMANDS.filter((command) => command.name === "/mode")).toHaveLength(1);
  const h = makeCommandContext();
  await runTuiCommand("/help", h.ctx);
  const lines = lastNoticeLines(h.model);
  expect(lines.filter((line) => line.includes("/compact"))).toHaveLength(1);
  const helpText = lines.join("\n");
  expect(helpText).toContain("SETUP /provider");
  expect(helpText).toContain("CHAT /mode");
  expect(helpText).toContain("SESSION /sessions");
  expect(helpText).toContain("KEYS ? help");
  expect(helpText).toContain("/allow-sensitive [on|off]");
  for (const command of TUI_COMMANDS) expect(helpText).toContain(command.name);
});

test("grouped /help fits 80x24 and 40-column viewports and lists every command", async () => {
  for (const width of [80, 40]) {
    for (const withUsage of [false, true]) {
      const h = makeCommandContext();
      await runTuiCommand("/help", h.ctx);
      const frame = renderTuiFrame(
        frameOptions(h.model, {
          width,
          height: 24,
          ...(withUsage ? { info: { ...info, usage: "Go 5h 2% · 7d 38% · 30d 55%" } } : {}),
        }),
      );
      for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
      const start = withUsage ? 4 : 3;
      const transcript = frame.lines.slice(start, 20).join("\n");
      expect(transcript).toContain("Commands");
      for (const heading of ["SETUP", "CHAT", "SESSION", "KEYS"]) {
        expect(transcript).toContain(heading);
      }
      for (const command of TUI_COMMANDS) expect(transcript).toContain(command.name);
    }
  }
});

test("applyTuiShortcut maps ? to /help only on an empty prompt and clears hint state", () => {
  const model = new TuiModel();
  expect(applyTuiShortcut(model, { name: "text", text: "?" })).toBe("/help");
  model.setInput("hello");
  expect(applyTuiShortcut(model, { name: "text", text: "?" })).toBeNull();
  model.setInput("");
  expect(applyTuiShortcut(model, { name: "text", text: "x" })).toBeNull();
  expect(applyTuiShortcut(model, { name: "enter" })).toBeNull();
  model.hintArmed = true;
  expect(applyTuiShortcut(model, { name: "text", text: "?" })).toBe("/help");
  expect(model.hintArmed).toBe(false);
  model.busy = true;
  expect(applyTuiShortcut(model, { name: "text", text: "?" })).toBeNull();
});

test("runTuiCommand /brain handles disabled, status, search, recent and errors", async () => {
  const disabled = makeCommandContext();
  await runTuiCommand("/brain", disabled.ctx);
  expect(lastNoticeLines(disabled.model)).toContain("disabled");

  const brain = {
    config: { url: "http://127.0.0.1:4777", pinFile: "/nope", allowRemote: false },
    health: async () => ({ ok: true, version: "1.2.3" }),
    search: async (query: string) => ({ query, results: [] }),
    recent: async () => ({ total: 0, sessions: [] }),
  };
  const enabled = makeCommandContext();
  enabled.runtime.brain = brain;
  await runTuiCommand("/brain", enabled.ctx);
  expect(lastNoticeLines(enabled.model).join("\n")).toContain("enabled · http://127.0.0.1:4777");
  expect(lastNoticeLines(enabled.model).join("\n")).toContain("v1.2.3");
  await runTuiCommand("/brain status", enabled.ctx);
  expect(lastNoticeLines(enabled.model).join("\n")).toContain("use /brain <query>");
  await runTuiCommand("/brain query", enabled.ctx);
  expect(lastNoticeLines(enabled.model).join("\n")).toContain("Second Brain search");
  await runTuiCommand("/brain recent", enabled.ctx);
  expect(lastNoticeLines(enabled.model).join("\n")).toContain("recent sessions");

  const failing = makeCommandContext();
  failing.runtime.brain = {
    ...brain,
    search: async () => {
      throw new Error("boom");
    },
  };
  await runTuiCommand("/brain query", failing.ctx);
  expect(lastErrorMessage(failing.model)).toBe("brain failed: boom");
});

test("TuiModel loadConversation rebuilds transcript from resumed messages", () => {
  const model = new TuiModel();
  model.loadConversation([
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi there" },
    { role: "assistant", content: "", toolCalls: [{ id: "1", name: "read", arguments: "{}" }] },
    { role: "tool", toolCallId: "1", toolName: "read", content: "file contents" },
    { role: "assistant", content: "", toolCalls: [{ id: "2", name: "edit", arguments: "{}" }] },
    { role: "tool", toolCallId: "2", toolName: "edit", content: "failed", isError: true },
  ]);
  expect(model.items.map((item) => item.kind)).toEqual(["user", "assistant", "tool", "tool"]);
  const tools = model.items.filter((item) => item.kind === "tool");
  expect(tools[0]?.kind === "tool" ? tools[0].display : undefined).toMatchObject({
    name: "read",
    target: "file contents",
    ok: true,
  });
  expect(tools[1]?.kind === "tool" ? tools[1].display.ok : true).toBe(false);
});

test("runTuiCommand restores files with /undo", async () => {
  const calls: Array<number | undefined> = [];
  const h = makeCommandContext({
    undo: async (count) => {
      calls.push(count);
      return { restored: ["a.txt", "b.txt"], remaining: 2 };
    },
  });
  await runTuiCommand("/undo", h.ctx);
  expect(calls).toEqual([1]);
  const notice = lastNoticeLines(h.model).join("\n");
  expect(notice).toContain("restored 2 files: a.txt, b.txt");
  expect(notice).toContain("2 undoable changes left in this session");
  await runTuiCommand("/undo 2", h.ctx);
  expect(calls).toEqual([1, 2]);
  await runTuiCommand("/undo 0", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /undo [count 1..50]");
  await runTuiCommand("/undo x", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /undo [count 1..50]");

  const failing = makeCommandContext({
    undo: async () => {
      throw new Error("nothing to undo");
    },
  });
  await runTuiCommand("/undo", failing.ctx);
  expect(lastErrorMessage(failing.model)).toBe("undo failed: nothing to undo");
  const unavailable = makeCommandContext();
  await runTuiCommand("/undo", unavailable.ctx);
  expect(lastErrorMessage(unavailable.model)).toBe("undo is not available");
});

test("runTuiCommand handles /redo and /fallback with validation", async () => {
  const calls: Array<number | undefined> = [];
  const h = makeCommandContext();
  h.ctx.redo = async (count) => {
    calls.push(count);
    return { restored: ["a.txt"], remaining: 1 };
  };
  await runTuiCommand("/redo", h.ctx);
  expect(calls).toEqual([1]);
  const notice = lastNoticeLines(h.model).join("\n");
  expect(notice).toContain("redid 1 file: a.txt");
  expect(notice).toContain("1 redoable change left in this session");
  await runTuiCommand("/redo 2", h.ctx);
  expect(calls).toEqual([1, 2]);
  await runTuiCommand("/redo 0", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /redo [count 1..50]");
  await runTuiCommand("/redo x", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /redo [count 1..50]");
  const failing = makeCommandContext({
    redo: async () => {
      throw new Error("nothing to redo");
    },
  });
  await runTuiCommand("/redo", failing.ctx);
  expect(lastErrorMessage(failing.model)).toBe("redo failed: nothing to redo");
  const unavailable = makeCommandContext();
  await runTuiCommand("/redo", unavailable.ctx);
  expect(lastErrorMessage(unavailable.model)).toBe("redo is not available");

  const setCalls: Array<string | undefined> = [];
  const f = makeCommandContext();
  f.ctx.runtime.setFallback = (spec) => {
    setCalls.push(spec);
    if (!spec || spec === "off") {
      f.ctx.agent.getFallback = () => undefined;
      return undefined;
    }
    if (spec === "bad") throw new Error("unknown provider");
    f.ctx.agent.getFallback = () => ({ name: "anthropic", model: "claude-x" });
    return { name: "anthropic", model: "claude-x" };
  };
  await runTuiCommand("/fallback", f.ctx);
  expect(lastNoticeLines(f.model).join("\n")).toContain("off (no fallback configured)");
  await runTuiCommand("/fallback anthropic/claude-x", f.ctx);
  expect(setCalls).toEqual(["anthropic/claude-x"]);
  expect(lastNoticeLines(f.model).join("\n")).toContain("fallback set to anthropic/claude-x");
  await runTuiCommand("/fallback", f.ctx);
  expect(lastNoticeLines(f.model).join("\n")).toContain("current: anthropic/claude-x");
  await runTuiCommand("/fallback off", f.ctx);
  expect(setCalls).toEqual(["anthropic/claude-x", "off"]);
  expect(lastNoticeLines(f.model).join("\n")).toContain("fallback disabled for this run");
  await runTuiCommand("/fallback bad", f.ctx);
  expect(lastErrorMessage(f.model)).toBe("fallback failed: unknown provider");
  const noFallback = makeCommandContext();
  await runTuiCommand("/fallback anthropic", noFallback.ctx);
  expect(lastErrorMessage(noFallback.model)).toBe("fallback is not available");
});

test("renderTuiFrame approval hint keeps deny and ctrl+c at 40 columns", () => {
  const panel = new ApprovalPromptModel({
    name: "write",
    target: "a.txt",
    args: { path: "a.txt" },
  }).renderPanel(40, plain);
  const model = new TuiModel();
  model.busy = true;
  model.activeTool = { name: "write", target: "a.txt" };
  const frame = renderTuiFrame(
    frameOptions(model, {
      width: 40,
      height: 16,
      menu: {
        lines: panel.lines,
        hint: panel.hint,
        focus: panel.focus,
        label: "approval",
      },
    }),
  );
  const text = frame.lines.join("\n");
  expect(text).toContain("Approve tool");
  expect(text).toContain("> approval");
  expect(text).toContain("n deny");
  expect(text).toContain("ctrl+c");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(40);
});

test("renderTuiFrame shows approval menu label and key hint while busy", () => {
  const model = new TuiModel();
  model.busy = true;
  model.activeTool = { name: "write", target: "a.txt" };
  const frame = renderTuiFrame(
    frameOptions(model, {
      menu: {
        lines: ["  Approve tool", "  write · a.txt"],
        hint: "y/enter approve · a approve all this turn · n/esc deny",
        focus: 1,
        label: "approval",
      },
    }),
  );
  const text = frame.lines.join("\n");
  expect(text).toContain("Approve tool");
  expect(frame.lines[21]).toContain("> approval");
  expect(frame.lines[23]).toContain("approve all this turn");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);
});

test("applyTurnEvent shows a fallback notice and status includes checkpoints/fallback", async () => {
  const model = new TuiModel();
  expect(
    applyTurnEvent(
      model,
      { type: "fallback", name: "backup", model: "b-model", reason: "HTTP 429\x1b[31m" },
      {},
    ),
  ).toBe("immediate");
  const notice = model.items.at(-1);
  expect(notice).toMatchObject({ kind: "notice", title: "Fallback", tone: "warn" });
  if (notice?.kind === "notice") {
    expect(notice.lines.join("\n")).toContain("primary failed: HTTP 429");
    expect(notice.lines.join("\n")).toContain("trying backup/b-model");
    expect(notice.lines.join("\n")).not.toContain("\x1b");
  }
  const h = makeCommandContext();
  h.ctx.agent.getUndoCount = () => 2;
  h.ctx.agent.getRedoCount = () => 1;
  h.ctx.agent.getFallback = () => ({ name: "backup", model: "b-model" });
  await runTuiCommand("/status", h.ctx);
  const status = lastNoticeLines(h.model).join("\n");
  expect(status).toContain("checkpoints: 2 undo · 1 redo (write/edit only; bash not tracked)");
  expect(status).toContain("fallback: backup/b-model");
});

test("runTuiCommand keeps the quota header when re-selecting opencode-go", async () => {
  const snapshot: UsageSnapshot = {
    fetchedAt: 1000,
    limited: false,
    windows: [
      { key: "rolling", label: "5h", usedPercent: 98, remainingPercent: 2, status: "ok" },
      { key: "weekly", label: "7d", usedPercent: 62, remainingPercent: 38, status: "ok" },
      { key: "monthly", label: "30d", usedPercent: 45, remainingPercent: 55, status: "ok" },
    ],
  };
  const h = makeCommandContext({
    provider: "opencode-go",
    model: "deepseek",
    usage: { snapshot, error: "refresh failed" },
    switchProvider: async (name, model) => ({ provider: name, model: model ?? "deepseek" }),
  });
  h.ctx.info.usage = "Go 5h 2% · 7d 38% · 30d 55% (stale)";
  await runTuiCommand("/provider opencode-go deepseek-next", h.ctx);
  expect(h.runtime.provider).toBe("opencode-go");
  expect(h.runtime.model).toBe("deepseek-next");
  expect(h.ctx.info.usage).toBe("Go 5h 2% · 7d 38% · 30d 55% (stale)");
});

test("runTuiCommand /update runs the updater and toggles auto-update", async () => {
  let auto = false;
  const setCalls: boolean[] = [];
  const h = makeCommandContext({
    update: async () => ({ status: "updated", from: "0.1.0", to: "0.2.0", path: "/usr/local/bin/kern" }),
    getAutoUpdate: () => auto,
    setAutoUpdate: (enabled) => {
      auto = enabled;
      setCalls.push(enabled);
    },
  });
  await runTuiCommand("/update", h.ctx);
  expect(lastNoticeLines(h.model)).toContain("updated kern 0.1.0 -> 0.2.0");
  expect(lastNoticeLines(h.model)).toContain("restart kern to use the new version");
  expect(h.model.items.at(-1)).toMatchObject({ kind: "notice", title: "Update", tone: "brand" });

  await runTuiCommand("/update auto", h.ctx);
  expect(lastNoticeLines(h.model)).toContain("auto-update off");
  expect(h.model.items.at(-1)).toMatchObject({ kind: "notice", footer: "saved in config.json · use /update auto on|off" });
  await runTuiCommand("/update auto on", h.ctx);
  expect(setCalls).toEqual([true]);
  expect(auto).toBe(true);
  expect(lastNoticeLines(h.model)).toContain("auto-update on");
  await runTuiCommand("/update auto off", h.ctx);
  expect(setCalls).toEqual([true, false]);
  expect(auto).toBe(false);
  await runTuiCommand("/update auto maybe", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /update [auto on|off]");
  await runTuiCommand("/update nonsense", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("usage: /update [auto on|off]");

  const upToDate = makeCommandContext({
    update: async () => ({ status: "up-to-date", current: "0.1.0", latest: "0.1.0" }),
  });
  await runTuiCommand("/update", upToDate.ctx);
  expect(lastNoticeLines(upToDate.model)).toEqual(["kern 0.1.0 is up to date"]);

  const skipped = makeCommandContext({
    update: async () => ({ status: "skipped", reason: "self-update requires the compiled kern binary" }),
  });
  await runTuiCommand("/update", skipped.ctx);
  expect(lastNoticeLines(skipped.model)).toContain("update skipped: self-update requires the compiled kern binary");
  expect(skipped.model.items.at(-1)).toMatchObject({ kind: "notice", title: "Update", tone: "warn" });

  const unavailable = makeCommandContext();
  await runTuiCommand("/update", unavailable.ctx);
  expect(lastErrorMessage(unavailable.model)).toBe("updating is not available");
  await runTuiCommand("/update auto on", unavailable.ctx);
  expect(lastErrorMessage(unavailable.model)).toBe("auto-update setting is not available");

  const failing = makeCommandContext({
    update: async () => {
      throw new Error("network down");
    },
  });
  await runTuiCommand("/update", failing.ctx);
  expect(lastErrorMessage(failing.model)).toBe("update failed: network down");

  const saveFails = makeCommandContext({
    setAutoUpdate: () => {
      throw new Error("disk full");
    },
  });
  await runTuiCommand("/update auto on", saveFails.ctx);
  expect(lastErrorMessage(saveFails.model)).toBe("could not save auto-update: disk full");
});

test("runTuiCommand /update reports progress, guards concurrency, aborts and notes env override", async () => {
  let resolveUpdate!: (result: { status: "up-to-date"; current: string; latest: string }) => void;
  let progressDuring: string | undefined;
  let updatingDuring = false;
  let signalSeen: AbortSignal | undefined;
  let optionsSeen: Parameters<NonNullable<ReplRuntime["update"]>>[0] | undefined;
  let h!: ReturnType<typeof makeCommandContext>;
  h = makeCommandContext({
    update: async (options) => {
      optionsSeen = options;
      signalSeen = options?.signal;
      updatingDuring = h.model.updating;
      return await new Promise((resolve) => {
        resolveUpdate = resolve;
      });
    },
  });
  const pending = runTuiCommand("/update", h.ctx);
  expect(h.model.updating).toBe(true);
  expect(h.model.updateProgress).toBe("checking for updates...");
  expect(h.model.updateAbort?.signal.aborted).toBe(false);
  expect(updatingDuring).toBe(true);
  await runTuiCommand("/update", h.ctx);
  expect(lastErrorMessage(h.model)).toBe("an update is already running");
  optionsSeen?.onProgress?.("downloading kern 0.2.0...");
  progressDuring = h.model.updateProgress;
  expect(progressDuring).toBe("downloading kern 0.2.0...");
  expect(signalSeen).toBe(h.model.updateAbort?.signal);
  h.model.updateAbort?.abort();
  resolveUpdate({ status: "up-to-date", current: "0.1.0", latest: "0.1.0" });
  await pending;
  expect(h.model.updating).toBe(false);
  expect(h.model.updateProgress).toBeUndefined();
  expect(h.model.updateAbort).toBeUndefined();
  expect(lastNoticeLines(h.model)).toContain("kern 0.1.0 is up to date");

  const aborted = makeCommandContext({
    update: async (options) =>
      await new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("update cancelled")));
      }),
  });
  const abortRun = runTuiCommand("/update", aborted.ctx);
  aborted.model.updateAbort?.abort();
  await abortRun;
  expect(lastErrorMessage(aborted.model)).toBe("update cancelled");

  let overriddenAuto = true;
  const overridden = makeCommandContext({
    getAutoUpdate: () => overriddenAuto,
    autoUpdateEnvOverride: () => false,
    setAutoUpdate: (enabled) => {
      overriddenAuto = enabled;
    },
  });
  await runTuiCommand("/update auto", overridden.ctx);
  expect(lastNoticeLines(overridden.model)).toContain("auto-update on");
  expect(lastNoticeLines(overridden.model)).toContain("KERN_AUTO_UPDATE=0 overrides this run");
  await runTuiCommand("/update auto off", overridden.ctx);
  expect(lastNoticeLines(overridden.model)).toContain("auto-update off");
  expect(lastNoticeLines(overridden.model)).not.toContain("KERN_AUTO_UPDATE=0 overrides this run");
});

test("renderTuiFrame shows updating progress and cancel hint", () => {
  const model = new TuiModel();
  model.updating = true;
  model.updateProgress = "downloading kern 0.2.0...";
  model.spinner = 1;
  const frame = renderTuiFrame(frameOptions(model, { width: 80, height: 16 }));
  expect(frame.lines).toHaveLength(16);
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);
  expect(frame.lines[13]).toContain("updating: downloading kern 0.2.0...");
  expect(frame.lines[15]).toContain("updating... · ctrl+c cancel");
  expect(frame.cursorVisible).toBe(false);
  const narrow = renderTuiFrame(frameOptions(model, { width: 24, height: 16 }));
  for (const line of narrow.lines) expect(displayWidth(line)).toBeLessThanOrEqual(24);
});

test("runTuiCommand shows /usage detail, refresh, errors and availability", async () => {
  const snapshot: UsageSnapshot = {
    fetchedAt: 1000,
    limited: false,
    windows: [
      { key: "rolling", label: "5h", usedPercent: 98, remainingPercent: 2, status: "ok", resetsAt: 1_000_000 },
      { key: "weekly", label: "7d", usedPercent: 62, remainingPercent: 38, status: "ok", resetsAt: 2_000_000 },
      { key: "monthly", label: "30d", usedPercent: 45, remainingPercent: 55, status: "ok", resetsAt: 3_000_000 },
    ],
  };
  const h = makeCommandContext({
    provider: "opencode-go",
    model: "deepseek",
    usage: { snapshot },
  });
  await runTuiCommand("/usage", h.ctx);
  const usageLines = lastNoticeLines(h.model);
  expect(usageLines[0]).toContain("5h: 2% left");
  expect(usageLines[1]).toContain("7d: 38% left");
  expect(usageLines[2]).toContain("30d: 55% left");
  const notice = h.model.items.at(-1);
  expect(notice?.kind === "notice" ? notice.footer : "").toContain("Go 5h 2% · 7d 38% · 30d 55%");

  let refreshed = 0;
  let refreshedSnapshot: UsageSnapshot | undefined;
  const lazy = makeCommandContext({
    provider: "opencode-go",
    model: "deepseek",
    usage: {
      get snapshot() {
        return refreshedSnapshot;
      },
      refresh: async () => {
        refreshed++;
        refreshedSnapshot = snapshot;
      },
    },
  });
  await runTuiCommand("/usage", lazy.ctx);
  expect(refreshed).toBe(1);
  expect(lastNoticeLines(lazy.model)[0]).toContain("5h: 2% left");

  const failing = makeCommandContext({
    provider: "opencode-go",
    model: "deepseek",
    usage: { error: "OpenCode Go rejected the API key (401)" },
  });
  await runTuiCommand("/usage", failing.ctx);
  expect(lastErrorMessage(failing.model)).toBe("usage: OpenCode Go rejected the API key (401)");

  const stale = makeCommandContext({
    provider: "opencode-go",
    model: "deepseek",
    usage: { snapshot, error: "refresh failed" },
  });
  await runTuiCommand("/usage", stale.ctx);
  expect(lastNoticeLines(stale.model).join("\n")).toContain("last refresh failed: refresh failed");
  expect(lastNoticeLines(stale.model)[0]).toContain("5h: 2% left");

  const disabled = makeCommandContext({ provider: "opencode-go", model: "deepseek" });
  await runTuiCommand("/usage", disabled.ctx);
  const disabledText = lastNoticeLines(disabled.model).join("\n");
  expect(disabledText).toContain("Usage fetch is disabled for this run");
  expect(disabledText).toContain("KERN_USAGE=0");

  const unavailable = makeCommandContext();
  await runTuiCommand("/usage", unavailable.ctx);
  expect(lastNoticeLines(unavailable.model).join("\n")).toContain("available only for opencode-go");
});

test("renderTuiFrame renders a question panel with optional custom answer input", () => {
  const model = new TuiModel();
  model.busy = true;
  const frame = renderTuiFrame(
    frameOptions(model, {
      question: {
        lines: ["┌─ Question ─┐", "│ Continue?  │", "└────────────┘"],
        hint: "up/down move · enter select · esc dismiss",
        focus: 1,
        input: { text: "custom", cursor: 3 },
      },
    }),
  );
  const text = frame.lines.join("\n");
  expect(text).toContain("Continue?");
  expect(text).toContain("up/down move");
  expect(frame.cursorVisible).toBe(true);
  expect(frame.cursorRow).toBeGreaterThan(0);
  expect(frame.cursorCol).toBeGreaterThan(0);

  const waiting = renderTuiFrame(
    frameOptions(model, {
      question: {
        lines: ["┌─ Question ─┐", "│ Continue?  │", "└────────────┘"],
        hint: "enter select · esc dismiss",
        focus: 1,
      },
    }),
  );
  expect(waiting.lines.join("\n")).toContain("answer question");
  expect(waiting.cursorVisible).toBe(false);
  expect(questionViewportHeight(24)).toBe(17);
  expect(questionViewportHeight(24, true)).toBe(16);
  expect(questionViewportHeight(10)).toBe(3);
  expect(questionViewportHeight(10, true)).toBe(2);
  expect(questionViewportHeight(5)).toBe(1);
  expect(questionViewportHeight(5, true)).toBe(1);
  const narrow = renderTuiFrame(
    frameOptions(model, {
      width: 40,
      height: 16,
      question: {
        lines: ["Question", "> Option A", "  Option B"],
        hint: "↑↓ · enter · esc · ctrl+c",
        focus: 1,
      },
    }),
  );
  expect(narrow.lines.join("\n")).toContain("ctrl+c");
  expect(narrow.lines.some((line) => displayWidth(line) > 40)).toBe(false);
});

test("runTuiCommand /export writes a redacted markdown transcript inside the workspace", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-tui-export-"));
  try {
    const h = makeCommandContext();
    h.ctx.runtime.cwd = dir;
    h.ctx.runtime.secrets = ["sk-live-secret"];
    (h.ctx.agent.messages as unknown as Array<{ role: string; content: string }>).push({
      role: "assistant",
      content: "token sk-live-secret",
    });
    await runTuiCommand("/export", h.ctx);
    const content = await fs.readFile(path.join(dir, "kern-transcript-current-session.md"), "utf8");
    expect(content).toContain("## User");
    expect(content).not.toContain("sk-live-secret");
    expect(content).toContain("[REDACTED]");
    expect(lastNoticeLines(h.model).join("\n")).toContain("kern-transcript-current-session.md");

    await runTuiCommand("/export ../outside.md", h.ctx);
    expect(lastErrorMessage(h.model)).toContain("export failed");
    expect(lastErrorMessage(h.model)).toContain("outside the workspace");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("shouldUseTui requires capable terminals and falls back for dumb/legacy", () => {
  const ttyIn = { isTTY: true, setRawMode: () => true };
  const ttyOut = { isTTY: true };
  expect(shouldUseTui({ TERM: "xterm-256color" }, ttyIn, ttyOut, "darwin")).toBe(true);
  expect(shouldUseTui({ TERM: "dumb" }, ttyIn, ttyOut, "darwin")).toBe(false);
  expect(shouldUseTui({ TERM: "xterm" }, { isTTY: false, setRawMode: () => true }, ttyOut, "darwin")).toBe(false);
  expect(shouldUseTui({ TERM: "xterm" }, { isTTY: true }, ttyOut, "darwin")).toBe(false);
  expect(shouldUseTui({ TERM: "" }, ttyIn, ttyOut, "win32")).toBe(false);
  expect(shouldUseTui({ WT_SESSION: "abc", TERM: "" }, ttyIn, ttyOut, "win32")).toBe(true);
  expect(shouldUseTui({ TERM: "xterm-256color" }, ttyIn, ttyOut, "win32")).toBe(true);
});
