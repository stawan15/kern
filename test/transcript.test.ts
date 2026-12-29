import { describe, expect, test } from "bun:test";
import { colorEnabled, createStyle, truecolorEnabled } from "../src/terminal/style.ts";
import {
  createLineState,
  formatBanner,
  formatMarkdownLine,
  formatPrompt,
  formatReceipt,
  formatReplHelp,
  formatReplHint,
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
    expect(color.brand("kern")).toBe("\x1b[36mkern\x1b[0m");
    expect(color.accent(">")).toBe("\x1b[94m>\x1b[0m");
    expect(color.muted("x")).toBe("\x1b[2mx\x1b[0m");
  });

  test("truecolor palette uses 24-bit escapes and respects color being enabled", () => {
    const truecolor = createStyle(true, true);
    expect(truecolor.brand("kern")).toBe("\x1b[38;2;148;196;176mkern\x1b[0m");
    expect(truecolor.accent(">")).toBe("\x1b[38;2;170;190;198m>\x1b[0m");
    expect(truecolor.ok("ok")).toBe("\x1b[38;2;148;196;160mok\x1b[0m");
    expect(truecolor.muted("x")).toBe("\x1b[38;2;130;138;144mx\x1b[0m");
    expect(createStyle(false, true).brand("kern")).toBe("kern");
  });

  test("truecolorEnabled detects known terminals but respects NO_COLOR and dumb terms", () => {
    expect(truecolorEnabled({ COLORTERM: "truecolor" })).toBe(true);
    expect(truecolorEnabled({ COLORTERM: "24bit" })).toBe(true);
    expect(truecolorEnabled({ TERM_PROGRAM: "ghostty" })).toBe(true);
    expect(truecolorEnabled({ WT_SESSION: "abc" })).toBe(true);
    expect(truecolorEnabled({ TERM: "foot" })).toBe(true);
    expect(truecolorEnabled({ TERM: "xterm-kitty" })).toBe(true);
    expect(truecolorEnabled({ TERM_PROGRAM: "alacritty" })).toBe(true);
    expect(truecolorEnabled({ TERM_PROGRAM: "ghostty" })).toBe(true);
    expect(truecolorEnabled({})).toBe(false);
    expect(truecolorEnabled({ TERM: "xterm-256color" })).toBe(false);
    expect(truecolorEnabled({ COLORTERM: "truecolor", NO_COLOR: "1" })).toBe(false);
    expect(truecolorEnabled({ COLORTERM: "truecolor", TERM: "dumb" })).toBe(false);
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

  test("colored diff code fences highlight headers, hunks, added and removed lines without changing text", () => {
    const plainState = createLineState();
    const input = [
      "```diff",
      "--- a/file",
      "+++ b/file",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      " context",
      "--- removed starts dashes",
      "+++ added starts pluses",
      "```",
      "after",
    ];
    const plainOut = input.map((line) => formatMarkdownLine(line, plain, plainState));
    expect(plainOut).toEqual([
      null,
      "  --- a/file",
      "  +++ b/file",
      "  @@ -1 +1 @@",
      "  -old",
      "  +new",
      "   context",
      "  --- removed starts dashes",
      "  +++ added starts pluses",
      null,
      "after",
    ]);

    const coloredState = createLineState();
    const colored = input.map((line) => formatMarkdownLine(line, color, coloredState));
    expect(colored[1]).toContain("\x1b[94m");
    expect(colored[1]).toContain("\x1b[1m");
    expect(colored[2]).toContain("\x1b[1m");
    expect(colored[3]).toContain("\x1b[");
    expect(colored[4]).toContain("\x1b[31m");
    expect(colored[5]).toContain("\x1b[32m");
    expect(colored[6]).toContain("\x1b[2m");
    // After the first hunk, ---/+++ lines are removed/added content, not headers.
    expect(colored[7]).toContain("\x1b[31m");
    expect(colored[8]).toContain("\x1b[32m");
    expect(colored[9]).toBeNull();
    expect(colored[10]).toBe("after");
    for (let i = 0; i < input.length; i++) {
      if (colored[i] === null) continue;
      expect(colored[i]!.replace(/\x1b\[[0-9;]*m/g, "")).toBe(plainOut[i] ?? "");
    }
  });

  test("colored diff fences reset headers at file and fence boundaries", () => {
    const input = [
      "```diff",
      "diff --git a/one b/one",
      "--- a/one",
      "+++ b/one",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/two b/two",
      "--- a/two",
      "+++ b/two",
      "@@ -1 +1 @@",
      "--- removed",
      "+++ added",
      "```",
      "```diff",
      "--- a/three",
      "+++ b/three",
      "@@ -1 +1 @@",
      "+x",
      "```",
    ];
    const plainState = createLineState();
    const plainOut = input.map((line) => formatMarkdownLine(line, plain, plainState));
    const coloredState = createLineState();
    const colored = input.map((line) => formatMarkdownLine(line, color, coloredState));
    expect(colored[1]).toContain("\x1b[1m");
    expect(colored[2]).toContain("\x1b[94m");
    expect(colored[2]).toContain("\x1b[1m");
    expect(colored[3]).toContain("\x1b[1m");
    expect(colored[5]).toContain("\x1b[31m");
    expect(colored[6]).toContain("\x1b[32m");
    expect(colored[8]).toContain("\x1b[94m");
    expect(colored[8]).toContain("\x1b[1m");
    expect(colored[9]).toContain("\x1b[1m");
    expect(colored[11]).toContain("\x1b[31m");
    expect(colored[12]).toContain("\x1b[32m");
    expect(colored[15]).toContain("\x1b[94m");
    expect(colored[15]).toContain("\x1b[1m");
    expect(colored[16]).toContain("\x1b[1m");
    expect(colored[18]).toContain("\x1b[32m");
    expect(colored[19]).toBeNull();
    for (let i = 0; i < input.length; i++) {
      if (colored[i] === null) continue;
      expect(colored[i]!.replace(/\x1b\[[0-9;]*m/g, "")).toBe(plainOut[i] ?? "");
    }
  });

  test("diff Index and combined headers reset header tracking", () => {
    const input = [
      "```diff",
      "Index: one",
      "--- a/one",
      "+++ b/one",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "diff --cc two",
      "--- a/two",
      "+++ b/two",
      "@@ -1 +1 @@",
      "--- removed",
      "+++ added",
      "```",
    ];
    const coloredState = createLineState();
    const colored = input.map((line) => formatMarkdownLine(line, color, coloredState));
    expect(colored[2]).toContain("\x1b[94m");
    expect(colored[2]).toContain("\x1b[1m");
    expect(colored[3]).toContain("\x1b[1m");
    expect(colored[8]).toContain("\x1b[94m");
    expect(colored[8]).toContain("\x1b[1m");
    expect(colored[9]).toContain("\x1b[1m");
    expect(colored[11]).toContain("\x1b[31m");
    expect(colored[12]).toContain("\x1b[32m");
  });

  test("inline markdown nests bold around code and links, and keeps escapes literal", () => {
    const nested = formatMarkdownLine(
      "- **`src/cli.ts` / `args.ts`** — flags and [**`kern` docs**](https://x.test) plus **bold `code`**",
      plain,
      createLineState(),
    );
    expect(nested).toBe("- src/cli.ts / args.ts — flags and kern docs (https://x.test) plus bold code");
    expect(nested).not.toContain("**");
    expect(nested).not.toContain("`");

    const colored = formatMarkdownLine(
      "- **`src/cli.ts` / `args.ts`** and [link](https://x.test)",
      color,
      createLineState(),
    );
    expect(colored).toContain("\x1b[1m");
    expect(colored).toContain("\x1b[33m");
    expect(colored?.replace(/\x1b\[[0-9;]*m/g, "")).toBe("- src/cli.ts / args.ts and link (https://x.test)");

    expect(formatMarkdownLine("\\*\\*literal\\*\\* and **open", plain, createLineState())).toBe(
      "**literal** and **open",
    );
  });

  test("double-underscore bold does not mangle dunder filenames", () => {
    const state = createLineState();
    for (const literal of [
      "src/__init__.py",
      "pkg/__main__.py",
      "foo.__init__",
      "foo_bar.py",
      "foo__bar__baz.ts",
    ]) {
      expect(formatMarkdownLine(literal, plain, state)).toBe(literal);
    }
    expect(formatMarkdownLine("__bold__ and __bold__, ok", plain, state)).toBe("bold and bold, ok");
    expect(formatMarkdownLine("__bold__.", plain, state)).toBe("bold.");
    expect(formatMarkdownLine("(__bold__)", plain, state)).toBe("(bold)");
    expect(formatMarkdownLine("**__bold__**", plain, state)).toBe("bold");
  });

  test("inline parser finishes linear work on long malformed markup", () => {
    const state = createLineState();
    const brackets = "[".repeat(4000);
    expect(formatMarkdownLine(brackets, plain, state)).toBe(brackets);
    const trailingBracket = `${"[".repeat(3000)}]`;
    expect(formatMarkdownLine(trailingBracket, plain, state)).toBe(trailingBracket);
    const stars = "**" + "a".repeat(4000);
    expect(formatMarkdownLine(stars, plain, state)).toBe(stars);
    const links = "[a](".repeat(1000);
    expect(formatMarkdownLine(links, plain, state)).toBe(links);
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

  test("banner is a compact ASCII header with mark, tagline, model, mode and cwd", () => {
    const info = { version: "0.1.0", model: "openai/gpt", mode: "auto", cwd: "/work" };
    const banner = formatBanner(info, plain);
    expect(banner).toBe(
      [
        "  >_  kern 0.1.0",
        "      terminal coding harness",
        "",
        "      model  openai/gpt",
        "      mode   auto",
        "      cwd    /work",
      ].join("\n"),
    );
    expect(banner).not.toMatch(/[^\x20-\x7e\n]/);
    const styled = formatBanner(info, color);
    expect(styled).toContain("\x1b[");
    expect(styled.replace(/\x1b\[[0-9;]*m/g, "")).toBe(banner);
  });

  test("REPL hint and prompts stay plain without color and style keys with color", () => {
    expect(formatReplHint(plain)).toBe("  enter send  |  /help commands  |  ctrl+c interrupt");
    expect(formatReplHint(plain)).not.toMatch(/[^\x20-\x7e]/);
    const coloredHint = formatReplHint(color);
    expect(coloredHint).toContain("\x1b[");
    expect(coloredHint.replace(/\x1b\[[0-9;]*m/g, "")).toBe(formatReplHint(plain));

    expect(formatPrompt(plain)).toBe("> ");
    expect(formatPrompt(plain, true)).toBe("... ");
    expect(formatPrompt(color)).toContain("\x1b[94m>\x1b[0m");
    expect(formatPrompt(color).replace(/\x1b\[[0-9;]*m/g, "")).toBe("> ");
    expect(formatPrompt(color, true).replace(/\x1b\[[0-9;]*m/g, "")).toBe("... ");
  });

  test("REPL help formats clean aligned commands and respects color", () => {
    const plainHelp = formatReplHelp(plain);
    expect(plainHelp).toBe(
      [
        "Commands:",
        "  /help    show this help",
        "  /mode    show or set mode: auto, plan or ask",
        "  /fallback show or set fallback provider/model for this run",
        "  /status  show mode, model, session, context, checkpoints/fallback",
        "  /diff    show files changed by write/edit this session",
        "  /export  export the transcript as markdown inside the workspace",
        "  /undo    restore files from checkpoints before write/edit",
        "  /redo    reapply undone write/edit checkpoints",
        "  /brain   search Second Brain or show status",
        "  /compact summarize older messages to free context",
        "  /update  update kern or toggle auto-update on/off",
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
