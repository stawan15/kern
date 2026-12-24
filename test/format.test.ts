import { expect, test } from "bun:test";
import {
  clipLines,
  clipTextLength,
  formatDuration,
  formatRetryNotice,
  formatTokens,
  plural,
  sanitizeTerminalText,
  truncate,
} from "../src/util/format.ts";

test("truncate counts code points and never splits emoji surrogate pairs", () => {
  expect(truncate("abcdef", 5)).toBe("ab...");
  expect(truncate("abcdef", 3)).toBe("...");
  expect(truncate("abcdef", 1)).toBe(".");
  expect(truncate("abcdef", 0)).toBe("");
  expect(truncate("😀😀😀😀😀", 4)).toBe("😀...");
  expect(truncate("😀😀", 10)).toBe("😀😀");
  expect(truncate("น้ำ".repeat(10), 6)).not.toContain("\uFFFD");
});

test("truncate respects grapheme clusters for Thai marks and emoji ZWJ sequences", () => {
  const thai = "น้ำ".repeat(6);
  expect(truncate(thai, 5)).toBe("น้ำน้ำ...");
  expect(truncate(thai, 5)).not.toContain("\uFFFD");
  const family = "👨‍👩‍👧‍👦";
  expect(truncate(family.repeat(5), 4)).toBe(`${family}...`);
});

test("clipLines caps by UTF-8 bytes and preserves multi-byte characters", () => {
  const thai = "ก".repeat(30); // 90 bytes
  const clipped = clipLines(thai, 100, 30);
  expect(clipped).toContain("ก".repeat(10));
  expect(clipped).toContain("output truncated (90 bytes)");
  expect(clipped).not.toContain("\uFFFD");
  const body = clipped.split("\n")[0] ?? "";
  expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(30);

  const emoji = "😀".repeat(20); // 80 bytes
  const emojiClipped = clipLines(emoji, 100, 21);
  expect(emojiClipped).toBe("😀😀😀😀😀\n... output truncated (80 bytes)");

  const cluster = "น้ำ";
  const clusterBytes = Buffer.byteLength(cluster, "utf8");
  const clusterClipped = clipLines(cluster.repeat(10), 100, clusterBytes * 3 + 2);
  expect(clusterClipped.split("\n")[0]).toBe(cluster.repeat(3));
  expect(clusterClipped).not.toContain("\uFFFD");
});

test("clipLines caps line count with a note", () => {
  const input = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
  const clipped = clipLines(input, 3, 1000);
  expect(clipped).toBe("line 1\nline 2\nline 3\n... 7 more lines");
});

test("sanitizeTerminalText strips escapes/controls but keeps newlines, tabs and Unicode", () => {
  expect(sanitizeTerminalText("a\x1b[31mb\x1b[0m\x07\x00c")).toBe("abc");
  expect(sanitizeTerminalText("\x1b]0;title\x07ok")).toBe("ok");
  expect(sanitizeTerminalText("a\tb\nน้ำ 😀")).toBe("a\tb\nน้ำ 😀");
});

test("small formatting helpers", () => {
  expect(formatDuration(42)).toBe("42ms");
  expect(formatDuration(1234)).toBe("1.2s");
  expect(formatDuration(65_000)).toBe("1m05s");
  expect(formatTokens(999)).toBe("999");
  expect(formatTokens(1500)).toBe("1.5k");
  expect(formatTokens(1_500_000)).toBe("1.5m");
  expect(plural(1, "tool")).toBe("1 tool");
  expect(plural(2, "tool")).toBe("2 tools");
  expect(
    formatRetryNotice({ attempt: 1, maxRetries: 2, delayMs: 2000, reason: "HTTP 429", status: 429 }),
  ).toBe("retry 1/2 in 2.0s (HTTP 429 rate limited)");
  expect(
    formatRetryNotice({ attempt: 2, maxRetries: 2, delayMs: 50, reason: "request timed out" }),
  ).toBe("retry 2/2 in 50ms (request timed out)");
  expect(
    formatRetryNotice({
      attempt: 1,
      maxRetries: 2,
      delayMs: 100,
      reason: "bad \x1b[31mred\x07\n  reason",
    }),
  ).toBe("retry 1/2 in 100ms (bad red reason)");
  expect(clipTextLength("aน้ำ😀x", 6)).toBe("aน้ำ😀");
  expect(clipTextLength("aน้ำ😀x", 4)).toBe("aน้ำ");
  expect(clipTextLength("😀😀😀", 5)).toBe("😀😀");
  expect(clipTextLength("น้ำ😀x", 10)).toBe("น้ำ😀x");
  expect(clipTextLength("abc", 0)).toBe("");
});
