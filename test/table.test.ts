import { expect, test } from "bun:test";
import { displayWidth } from "../src/terminal/ansi.ts";
import { createStyle } from "../src/terminal/style.ts";
import { parseMarkdownTable, renderMarkdownTable, type MarkdownTable } from "../src/terminal/table.ts";

const plain = createStyle(false);
const truecolor = createStyle(true, true);

const sampleLines = [
  "| Area | Files | Responsibility |",
  "| --- | --- | --- |",
  "| CLI & config | `src/args.ts`, `src/cli.ts`, `src/config.ts` | Flag parsing (--provider, --model, --base-url, --max-steps, -p, --no-tui, --continue, plan mode), env-var resolution, and dispatch to one of three UIs. |",
  "| Agent loop | `src/agent/loop.ts`, `src/agent/prompt.ts` | Multi-step loop: stream model → run tool calls → feed results back → repeat until final text or `maxSteps` (default 100) |",
  "| Terminal UI | `src/terminal/tui.ts` (biggest file, 1236 lines), `transcript.ts`, `ansi.ts`, `style.ts` | Antigravity-inspired full-screen alt-screen TUI with block `>_` mark, markdown streaming, mouse wheel scroll, resize reflow |",
];

test("parses GFM tables with alignment, escaped pipes and code-span pipes", () => {
  const lines = [
    "| Name | Align | Note |",
    "| :--- | :---: | ---: |",
    "| `a | b` | **bold** | x \\| y |",
    "| tail | mid | end |",
  ];
  const parsed = parseMarkdownTable(lines, 0);
  expect(parsed?.next).toBe(4);
  expect(parsed?.table.header).toEqual(["Name", "Align", "Note"]);
  expect(parsed?.table.align).toEqual(["left", "center", "right"]);
  expect(parsed?.table.rows).toEqual([
    ["`a | b`", "**bold**", "x | y"],
    ["tail", "mid", "end"],
  ]);
});

test("accepts mixed pipe styles and stops at blank lines or block markers", () => {
  const mixed1 = parseMarkdownTable(
    ["| A | B |", "| --- | --- |", "1 | 2", "| 3 | 4 |", "", "tail"],
    0,
  );
  expect(mixed1?.table.rows).toEqual([
    ["1", "2"],
    ["3", "4"],
  ]);
  expect(mixed1?.next).toBe(4);
  const mixed2 = parseMarkdownTable(
    ["A | B", "--- | ---", "| 1 | 2 |", "- item | not row"],
    0,
  );
  expect(mixed2?.table.rows).toEqual([["1", "2"]]);
  expect(mixed2?.next).toBe(3);
  const trailing = parseMarkdownTable(
    ["| A | B |", "| --- | --- |", "| 1 | 2 |", "note | prose", "", "after"],
    0,
  );
  expect(trailing?.table.rows).toEqual([
    ["1", "2"],
    ["note", "prose"],
  ]);
  expect(trailing?.next).toBe(4);
  expect(parseMarkdownTable(["  | A | B |", "  | --- | --- |"], 0)).toBeNull();
  expect(parseMarkdownTable(["- item | A", "| --- | --- |"], 0)).toBeNull();
});

test("handles unmatched backticks and escaped pipe/backslash parity", () => {
  const unmatched = parseMarkdownTable(["| `oops | col2 |", "| --- | --- |", "| a | b |"], 0);
  expect(unmatched?.table.header).toEqual(["`oops", "col2"]);
  expect(unmatched?.table.rows).toEqual([["a", "b"]]);
  const escaped = parseMarkdownTable(["| A | B\\|C |", "| --- | --- |"], 0);
  expect(escaped?.table.header).toEqual(["A", "B|C"]);
  const doubleBackslash = parseMarkdownTable(["| A | B\\\\|", "| --- | --- |"], 0);
  expect(doubleBackslash?.table.header).toHaveLength(2);
  expect(doubleBackslash?.table.header[1]).toContain("B");

  const escapedInCode = parseMarkdownTable(
    ["| A | B |", "| --- | --- |", "| x | b `\\|` az |"],
    0,
  );
  expect(escapedInCode?.table.rows).toEqual([["x", "b `|` az"]]);

  const codePipeProse = parseMarkdownTable(
    ["| A | B |", "| --- | --- |", "| 1 | 2 |", "Use `a | b` here"],
    0,
  );
  expect(codePipeProse?.table.rows).toEqual([["1", "2"]]);
  expect(codePipeProse?.next).toBe(3);
});

test("rejects malformed tables and stops before trailing prose", () => {
  expect(parseMarkdownTable(["| A | B |", "| nope | nope |"], 0)).toBeNull();
  expect(parseMarkdownTable(["plain text", "| --- |"], 0)).toBeNull();
  const parsed = parseMarkdownTable(["| A | B |", "| --- | --- |", "| 1 | 2 |", "", "after"], 0);
  expect(parsed?.table.rows).toEqual([["1", "2"]]);
  expect(parsed?.next).toBe(3);
  const piped = parseMarkdownTable(["| A | B |", "| --- | --- |", "| 1 | 2 |", "prose without pipe"], 0);
  expect(piped?.table.rows).toEqual([["1", "2"]]);
  expect(piped?.next).toBe(3);
});

test("renders a box table with inline markdown, wrapping and bounded width", () => {
  const parsed = parseMarkdownTable(sampleLines, 0);
  expect(parsed).not.toBeNull();
  const lines = renderMarkdownTable(parsed!.table, plain, 76);
  expect(lines[0]?.startsWith("┌")).toBe(true);
  expect(lines.at(-1)?.startsWith("└")).toBe(true);
  expect(lines.some((line) => line.startsWith("├"))).toBe(true);
  for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(76);
  expect(new Set(lines.map((line) => displayWidth(line))).size).toBe(1);
  const text = lines.join("\n");
  expect(text).toContain("CLI &");
  expect(text).toContain("config");
  expect(text).toContain("src/args.ts");
  expect(text).toContain("Multi-step loop");
  expect(text).not.toContain("**");
  expect(text).not.toContain("`");
  expect(text).not.toContain("| --- |");
});

test("renders alignment in table cells", () => {
  const table: MarkdownTable = {
    header: ["N", "Val", "Mid"],
    align: ["left", "right", "center"],
    rows: [["x", "42", "ok"]],
  };
  const lines = renderMarkdownTable(table, plain, 60);
  const row = lines.find((line) => line.includes("x") && line.includes("42"));
  expect(row).toBeDefined();
  expect(row?.endsWith("│  42 │ ok  │")).toBe(true);
});

test("falls back to stacked cards on narrow widths or too many columns", () => {
  const parsed = parseMarkdownTable(sampleLines, 0)!;
  const cards = renderMarkdownTable(parsed.table, plain, 30);
  expect(cards.join("\n")).not.toContain("┌");
  expect(cards.join("\n")).toContain("Area:");
  expect(cards.join("\n")).toContain("Responsibility:");
  for (const line of cards) expect(displayWidth(line)).toBeLessThanOrEqual(30);

  const narrow = renderMarkdownTable(parsed.table, plain, 46);
  expect(narrow.join("\n")).not.toContain("┌");
  expect(narrow.join("\n")).toContain("Area:");

  const tiny = renderMarkdownTable(parsed.table, plain, 10);
  for (const line of tiny) expect(displayWidth(line)).toBeLessThanOrEqual(10);

  const small: MarkdownTable = { header: ["A", "B"], align: ["left", "left"], rows: [["x", "y"]] };
  for (const width of [1, 2, 3, 4, 5, 6]) {
    const lines = renderMarkdownTable(small, plain, width);
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
  }

  const markdownHeader: MarkdownTable = {
    header: ["**Area**", "`File`"],
    align: ["left", "left"],
    rows: [["CLI", "`src/a.ts`"]],
  };
  const headerCards = renderMarkdownTable(markdownHeader, plain, 30);
  const headerText = headerCards.join("\n");
  expect(headerText).toContain("Area:");
  expect(headerText).toContain("File:");
  expect(headerText).not.toContain("**");
  expect(headerText).not.toContain("`");

  const wide: MarkdownTable = {
    header: ["A", "B", "C", "D", "E", "F", "G", "H"],
    align: ["left", "left", "left", "left", "left", "left", "left", "left"],
    rows: [["1", "2", "3", "4", "5", "6", "7", "8"]],
  };
  const cardTable = renderMarkdownTable(wide, plain, 60);
  expect(cardTable.join("\n")).not.toContain("┌");
  expect(cardTable.join("\n")).toContain("A: 1");
  for (const line of cardTable) expect(displayWidth(line)).toBeLessThanOrEqual(60);
});

test("normalizes mismatched direct-renderer rows to header width", () => {
  const table: MarkdownTable = {
    header: ["A", "B"],
    align: ["left", "left"],
    rows: [["only"], ["x", "y", "extra"]],
  };
  const lines = renderMarkdownTable(table, plain, 40);
  expect(new Set(lines.map((line) => displayWidth(line))).size).toBe(1);
  const text = lines.join("\n");
  expect(text).toContain("only");
  expect(text).toContain("x");
  expect(text).toContain("y");
  expect(text).not.toContain("extra");
});

test("keeps Thai/emoji cell widths aligned and styled output strips to plain", () => {
  const table: MarkdownTable = {
    header: ["ชื่อ", "Note"],
    align: ["left", "left"],
    rows: [
      ["น้ำ", "😀 ok"],
      ["สวัสดี", "**bold** and `code`"],
    ],
  };
  const plainLines = renderMarkdownTable(table, plain, 50);
  expect(new Set(plainLines.map((line) => displayWidth(line))).size).toBe(1);
  for (const line of plainLines) expect(displayWidth(line)).toBeLessThanOrEqual(50);

  const colored = renderMarkdownTable(table, truecolor, 50);
  expect(colored.join("\n")).toContain("\x1b[38;2;");
  const stripped = colored.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  expect(stripped).toEqual(plainLines);
});
