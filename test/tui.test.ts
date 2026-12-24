import { expect, test } from "bun:test";
import { displayWidth } from "../src/terminal/ansi.ts";
import { createStyle } from "../src/terminal/style.ts";
import { renderTuiFrame, TuiInputParser, TuiModel, type TuiFrameOptions, type TuiItem } from "../src/terminal/tui.ts";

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
    welcome: model.welcome,
    inputText: model.inputText(),
    inputCursor: model.cursor,
    busy: model.busy,
    spinner: model.spinner,
    scrollOffset: model.scrollOffset,
    hintArmed: model.hintArmed,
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
  expect(parser.feed("\x03\x04\x7f\x15\x0b\x17\x1b")).toEqual([
    { name: "ctrl-c" },
    { name: "ctrl-d" },
    { name: "backspace" },
    { name: "ctrl-u" },
    { name: "ctrl-k" },
    { name: "ctrl-w" },
    { name: "esc" },
  ]);
  expect(parser.feed("\x1b[")).toEqual([]);
  expect(parser.feed("A")).toEqual([{ name: "up" }]);
});

test("TuiInputParser handles bracketed paste split across chunks", () => {
  const parser = new TuiInputParser();
  expect(parser.feed("a\x1b[200~line1\nline2")).toEqual([{ name: "text", text: "a" }]);
  expect(parser.feed(" more\x1b[201~b")).toEqual([
    { name: "paste", text: "line1\nline2 more" },
    { name: "text", text: "b" },
  ]);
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

test("TuiModel sanitizes pasted newlines, ignores empty submits and supports clear", () => {
  const model = new TuiModel();
  const parser = new TuiInputParser();
  feed(model, parser, "  \r");
  expect(model.inputText()).toBe("");
  feed(model, parser, "\x1b[200~line1\nline2\tend\x1b[201~");
  expect(model.inputText()).toBe("line1 line2 end");
  const actions = feed(model, parser, "\r");
  expect(actions).toEqual([{ action: "submit", text: "line1 line2 end" }]);
  expect(model.welcome).toBe(false);
  model.items.push({ kind: "user", text: "x" });
  model.clearConversation();
  expect(model.items).toEqual([]);
  expect(model.welcome).toBe(true);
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

test("TuiModel Escape dismisses welcome and PageUp/PageDown scroll transcript", () => {
  const model = new TuiModel();
  const parser = new TuiInputParser();
  expect(model.welcome).toBe(true);
  feed(model, parser, "\x1b");
  expect(model.welcome).toBe(false);
  feed(model, parser, "\x1b[5~\x1b[5~\x1b[6~", 4);
  expect(model.scrollOffset).toBe(4);
  model.scrollOffset = 0;
  feed(model, parser, "\x1b[6~", 10);
  expect(model.scrollOffset).toBe(0);
});

test("renderTuiFrame lays out header, welcome, input box and footer", () => {
  const model = new TuiModel();
  const frame = renderTuiFrame(frameOptions(model));
  expect(frame.lines).toHaveLength(24);
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);

  const text = frame.lines.join("\n");
  expect(frame.lines[0]).toContain("██");
  expect(frame.lines[0]).toContain("kern 0.1.0");
  expect(frame.lines[1]).toContain("terminal coding harness");
  expect(frame.lines[2]).toContain("opencode-go/deepseek-v4.1-flash");
  expect(frame.lines[3]).toContain("auto");
  expect(frame.lines[3]).toContain("/Users/you/kern");
  expect(text).toContain("│ kern 0.1.0");
  expect(text).toContain("A small, clean coding harness for the terminal.");
  expect(text).toContain("esc to dismiss · /help for commands");

  expect(frame.lines[20]).toBe("─".repeat(80));
  expect(frame.lines[21]).toContain("> Ask Kern to build, fix or explain...");
  expect(frame.lines[22]).toBe("─".repeat(80));
  expect(frame.lines[23]).toContain("? /help for commands");
  expect(frame.lines[23]).toContain("auto · opencode-go/deepseek-v4.1-flash");
  expect(frame.cursorVisible).toBe(true);
  expect(frame.cursorRow).toBe(21);
  expect(frame.cursorCol).toBe(4);
  expect(frame.transcriptHeight).toBe(14);
});

test("renderTuiFrame truecolor styling strips back to the plain frame", () => {
  const model = new TuiModel();
  const plainFrame = renderTuiFrame(frameOptions(model));
  const colorFrame = renderTuiFrame(frameOptions(model, { style: truecolor }));
  const joined = colorFrame.lines.join("\n");
  expect(joined).toContain("\x1b[38;2;66;133;244m");
  expect(joined).toContain("\x1b[38;2;253;214;99m");
  const stripped = colorFrame.lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  expect(stripped).toEqual(plainFrame.lines);
});

test("renderTuiFrame adapts to narrow 40-column layouts without overflow", () => {
  const model = new TuiModel();
  const frame = renderTuiFrame(frameOptions(model, { width: 40, height: 12 }));
  expect(frame.lines).toHaveLength(12);
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(40);
  const text = frame.lines.join("\n");
  expect(text).toContain("kern 0.1.0");
  expect(frame.lines[8]).toBe("─".repeat(40));
  expect(frame.lines[9]).toContain("> Ask Kern");
  expect(frame.lines[10]).toBe("─".repeat(40));
  expect(frame.lines[11]).toContain("auto · opencode-go");
  expect(frame.cursorCol).toBeLessThan(40);
  expect(frame.transcriptHeight).toBeGreaterThan(0);
});

test("renderTuiFrame shows input, cursor, busy spinner and exit hint", () => {
  const model = new TuiModel();
  model.welcome = false;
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
  expect(armed.lines.join("\n")).not.toContain("A small, clean coding harness");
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
  model.welcome = false;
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
  expect(text).toContain("│ Commands");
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
