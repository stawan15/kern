import { expect, test } from "bun:test";
import { displayWidth, tailToWidth, truncateToWidth, wrapAnsiLine } from "../src/terminal/ansi.ts";
import { createStyle } from "../src/terminal/style.ts";

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

test("displayWidth ignores ANSI and measures Thai/emoji graphemes", () => {
  expect(displayWidth("hello")).toBe(5);
  expect(displayWidth("สวัสดี")).toBe(4);
  expect(displayWidth("😀")).toBe(2);
  expect(displayWidth("\x1b[38;2;148;196;176mkern\x1b[0m")).toBe(4);
});

test("truncateToWidth and tailToWidth respect display cells", () => {
  expect(truncateToWidth("abcdefgh", 5)).toBe("ab...");
  expect(truncateToWidth("abcdefgh", 2)).toBe("..");
  expect(truncateToWidth("😀😀😀😀", 5)).toBe("😀...");
  expect(truncateToWidth("short", 10)).toBe("short");
  expect(tailToWidth("/Users/someone/projects/kern", 9)).toBe("...s/kern");
  expect(tailToWidth("short", 10)).toBe("short");
});

test("wrapAnsiLine wraps long Thai/emoji lines without overflowing or splitting clusters", () => {
  const input = "น้ำ".repeat(12) + "😀😀😀";
  const lines = wrapAnsiLine(input, 10);
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(10);
  expect(lines.join("")).toBe(input);
  expect(lines.join("")).not.toContain("\uFFFD");
  expect(wrapAnsiLine("", 10)).toEqual([""]);
});

test("wrapAnsiLine preserves SGR styling across wrapped lines", () => {
  const style = createStyle(true, true);
  const input = style.brand("kern ".repeat(8).trim());
  const lines = wrapAnsiLine(input, 12);
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines) {
    expect(displayWidth(line)).toBeLessThanOrEqual(12);
    expect(line.startsWith("\x1b[38;2;148;196;176m")).toBe(true);
    expect(line.endsWith("\x1b[0m")).toBe(true);
  }
  expect(lines.map(stripAnsi).join("")).toBe("kern ".repeat(8).trim());
});

test("wrapAnsiLine wraps at word boundaries before splitting long tokens", () => {
  const input = "modify the project it's running in without permission";
  const lines = wrapAnsiLine(input, 20);
  expect(lines.every((line) => displayWidth(line) <= 20)).toBe(true);
  expect(lines.join("")).toBe(input);
  expect(lines.some((line) => /^\s*odify/.test(line))).toBe(false);
  expect(lines.join("|")).toBe("modify the project |it's running in |without permission");

  const longToken = "a".repeat(25);
  expect(wrapAnsiLine(longToken, 10)).toEqual(["aaaaaaaaaa", "aaaaaaaaaa", "aaaaa"]);
});

test("wrapAnsiLine keeps SGR active across embedded newlines", () => {
  const style = createStyle(true, true);
  const lines = wrapAnsiLine(style.brand("alpha\nbeta"), 10);
  expect(lines).toHaveLength(2);
  for (const line of lines) {
    expect(line.startsWith("\x1b[38;2;148;196;176m")).toBe(true);
    expect(line.endsWith("\x1b[0m")).toBe(true);
  }
  expect(lines.map(stripAnsi)).toEqual(["alpha", "beta"]);
});

test("wrapAnsiLine handles boundary spaces without mid-word splits", () => {
  expect(wrapAnsiLine("a".repeat(10) + " b", 10)).toEqual(["aaaaaaaaaa", "b"]);
  const lines = wrapAnsiLine("    hello world", 8);
  expect(lines.every((line) => displayWidth(line) <= 8)).toBe(true);
  expect(lines.join("|")).toBe("   hello|world");
});

test("wrapAnsiLine can break path-like tokens after slashes without losing text", () => {
  const path = "src/terminal/tui.ts";
  expect(wrapAnsiLine(path, 10)).toEqual(["src/", "terminal/", "tui.ts"]);
  const url = "https://example.com/some/long/path";
  const lines = wrapAnsiLine(url, 12);
  expect(lines.every((line) => displayWidth(line) <= 12)).toBe(true);
  expect(lines.join("")).toBe(url);
});

test("wrapAnsiLine expands tabs and splits embedded newlines into separate lines", () => {
  expect(wrapAnsiLine("a\tb", 10)).toEqual(["a    b"]);
  expect(wrapAnsiLine("first\nsecond line", 20)).toEqual(["first", "second line"]);
  expect(wrapAnsiLine("a\n\nb", 5)).toEqual(["a", "", "b"]);
  expect(wrapAnsiLine("😀", 1)).toEqual(["?"]);
  expect(displayWidth(wrapAnsiLine("😀", 1)[0] ?? "")).toBeLessThanOrEqual(1);
});
