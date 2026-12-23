import { describe, expect, test } from "bun:test";
import { colorEnabled, createStyle } from "../src/terminal/style.ts";
import {
  createLineState,
  formatBanner,
  formatMarkdownLine,
  formatReceipt,
  formatReplHelp,
  formatToolLine,
  StreamRenderer,
} from "../src/terminal/transcript.ts";

const plain = createStyle(false);
const color = createStyle(true);

describe("style", () => {
  test("NO_COLOR, TERM=dumb and non-TTY disable color; otherwise TTY enables it", () => {
    expect(colorEnabled({ NO_COLOR: "1" }, { isTTY: true })).toBe(false);
    expect(colorEnabled({ NO_COLOR: "" }, { isTTY: true })).toBe(false);
    expect(colorEnabled({ TERM: "dumb" }, { isTTY: true })).toBe(false);
    expect(colorEnabled({}, { isTTY: false })).toBe(false);
    expect(colorEnabled({}, { isTTY: true })).toBe(true);
  });

  test("plain style never emits ANSI and colored style wraps with reset", () => {
    expect(plain.bold("x")).toBe("x");
    expect(color.bold("x")).toBe("\x1b[1mx\x1b[0m");
    expect(color.green("ok")).toBe("\x1b[32mok\x1b[0m");
  });
});

describe("markdown line renderer", () => {
  test("renders headings, lists, quotes, rules and inline marks as plain ASCII text", () => {
    const state = createLineState();
    const lines = [
      "# Title",
      "",
      "## Section",
      "Text with **bold**, `code` and [link](https://x.test).",
      "- item one",
      "* item two",
      "1. first",
      "> quoted",
      "---",
      "",
    ].map((line) => formatMarkdownLine(line, plain, state));
    expect(lines).toEqual([
      "Title",
      "",
      "Section",
      "Text with bold, code and link (https://x.test).",
      "- item one",
      "* item two",
      "1. first",
      "> quoted",
      "---",
      "",
    ]);
    expect(lines.join("\n")).not.toMatch(/[^\x20-\x7e\n]/);
  });

  test("handles fenced code blocks and skips collapse repeated blank lines", () => {
    const state = createLineState();
    const out = [
      "before",
      "```ts",
      "const x = 1;",
      "",
      "  indented();",
      "```",
      "",
      "after",
    ].map((line) => formatMarkdownLine(line, plain, state));
    expect(out).toEqual(["before", null, "  const x = 1;", null, "    indented();", null, "", "after"]);
  });

  test("colored inline markdown carries ANSI but stripping it yields the same text", () => {
    const out = formatMarkdownLine("Use `code` and **bold** [docs](https://x.test)", color, createLineState());
    expect(out).toContain("\x1b[");
    expect(out?.replace(/\x1b\[[0-9;]*m/g, "")).toBe("Use code and bold docs (https://x.test)");
  });

  test("passes non-ASCII content such as Thai, SARA AM and emoji through untouched", () => {
    const state = createLineState();
    const text = "สวัสดีครับ น้ำ วันนี้ช่วยตรวจโค้ดหน่อย 😀";
    expect(formatMarkdownLine(text, plain, state)).toBe(text);
    const colored = formatMarkdownLine(text, color, createLineState());
    expect(colored?.replace(/\x1b\[[0-9;]*m/g, "")).toBe(text);
  });

  test("strips terminal escape sequences and control characters from untrusted text", () => {
    const state = createLineState();
    expect(formatMarkdownLine("hello \x1b[2Jworld\x07\r!", plain, state)).toBe("hello world!");
    expect(formatMarkdownLine("\x1b]0;title\x07safe", plain, createLineState())).toBe("safe");
    const tool = formatToolLine(
      { name: "read", target: "a\x1b[31m.ts", detail: "42\x07 lines", ok: true, durationMs: 10 },
      plain,
    );
    expect(tool).not.toContain("\x1b");
    expect(tool).not.toContain("\x07");
  });

  test("heading parsing keeps trailing hashes that belong to the text", () => {
    const state = createLineState();
    expect(formatMarkdownLine("# C#", plain, state)).toBe("C#");
    expect(formatMarkdownLine("## Title ##", plain, state)).toBe("Title");
    expect(formatMarkdownLine("### F# notes", plain, state)).toBe("F# notes");
  });
});

describe("StreamRenderer", () => {
  test("buffers split chunks, emits complete lines and flushes the tail", () => {
    const chunks: string[] = [];
    const renderer = new StreamRenderer(plain, (s) => chunks.push(s));
    renderer.push("Hel");
    renderer.push("lo\n\nWor");
    expect(chunks.join("")).toBe("Hello\n\n");
    expect(renderer.didWrite()).toBe(true);
    renderer.push("ld");
    renderer.finish();
    expect(chunks.join("")).toBe("Hello\n\nWorld\n");
    expect(renderer.didWrite()).toBe(false);
  });
});

describe("tool, receipt and banner lines", () => {
  test("tool line formats ok, failed and timing using ASCII marks only", () => {
    expect(
      formatToolLine({ name: "read", target: "a.ts", detail: "42 lines", ok: true, durationMs: 120 }, plain),
    ).toBe("  read   a.ts  42 lines");
    expect(formatToolLine({ name: "bash", target: "bun test", ok: true, durationMs: 1200 }, plain)).toBe(
      "  bash   bun test  ok  1.2s",
    );
    const failed = formatToolLine(
      { name: "edit", target: "a.ts", detail: "not found", ok: false, durationMs: 30 },
      plain,
    );
    expect(failed).toBe("  edit   a.ts  not found  failed  30ms");
    expect(failed).not.toMatch(/[^\x20-\x7e]/);
  });

  test("tool line preserves Thai/emoji targets and truncation never splits characters", () => {
    const target = "น้ำ".repeat(40) + "😀";
    const line = formatToolLine({ name: "read", target, detail: "1 lines", ok: true, durationMs: 10 }, plain);
    expect(line).toContain("น้ำ");
    expect(line).toContain("😀");
    expect(line).not.toContain("\uFFFD");
  });

  test("receipt shows duration, tools and usage only when present, with ASCII separators", () => {
    const basic = formatReceipt({ durationMs: 2100, tools: 2, usage: {} }, plain);
    expect(basic).toBe("  ok  2.1s  2 tools");
    const full = formatReceipt(
      { durationMs: 900, tools: 1, usage: { inputTokens: 1200, outputTokens: 180 } },
      plain,
    );
    expect(full).toBe("  ok  900ms  1 tool  1.2k in / 180 out");
    expect(full).not.toMatch(/[^\x20-\x7e]/);
  });

  test("banner is a compact ASCII header with mark, version, model, mode and cwd", () => {
    const info = { version: "0.1.0", model: "openai/gpt", mode: "auto", cwd: "/work" };
    const banner = formatBanner(info, plain);
    expect(banner).toBe(
      ["  >_  kern 0.1.0", "      model  openai/gpt", "      mode   auto", "      cwd    /work"].join("\n"),
    );
    expect(banner).not.toMatch(/[^\x20-\x7e\n]/);
    const styled = formatBanner(info, color);
    expect(styled).toContain("\x1b[");
    expect(styled.replace(/\x1b\[[0-9;]*m/g, "")).toBe(banner);
  });

  test("REPL help formats clean aligned commands and respects color", () => {
    const plainHelp = formatReplHelp(plain);
    expect(plainHelp).toBe(
      [
        "Commands:",
        "  /help    show this help",
        "  /clear   clear the conversation and start a new session",
        "  /exit    quit (also /quit)",
        "End a line with \\ to continue on the next line.",
      ].join("\n") + "\n",
    );
    expect(plainHelp).not.toMatch(/[^\x20-\x7e\n]/);
    const colored = formatReplHelp(color);
    expect(colored).toContain("\x1b[");
    expect(colored.replace(/\x1b\[[0-9;]*m/g, "")).toBe(plainHelp);
  });

  test("colored tool names keep the same plain text when ANSI is stripped", () => {
    const tool = { name: "read", target: "a.ts", detail: "42 lines", ok: true, durationMs: 120 };
    expect(formatToolLine(tool, plain)).toBe("  read   a.ts  42 lines");
    const colored = formatToolLine(tool, color);
    expect(colored).toContain("\x1b[36m");
    expect(colored.replace(/\x1b\[[0-9;]*m/g, "")).toBe("  read   a.ts  42 lines");
  });
});
