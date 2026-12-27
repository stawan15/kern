import { expect, test } from "bun:test";
import {
  contextUsageTone,
  estimateContextTokens,
  estimateTokens,
  formatContextCompact,
  formatContextUsage,
  hasCompactableHistory,
  shouldAutoCompact,
} from "../src/context.ts";

test("estimates tokens and formats context usage with or without limits", () => {
  expect(estimateTokens("")).toBe(0);
  expect(estimateTokens("abcd")).toBe(1);
  expect(estimateTokens("a".repeat(40))).toBe(10);
  expect(
    estimateContextTokens(
      [{ role: "user", content: "hello" }],
      "system",
      [{ name: "read", description: "read", parameters: {} }],
    ),
  ).toBeGreaterThan(0);
  expect(formatContextUsage(1234)).toBe("~1,234 tokens (estimated)");
  expect(formatContextUsage(1234, 100_000)).toBe("~1,234 tokens / 100K (1%)");
  expect(formatContextUsage(500_000, 1_000_000)).toBe("~500,000 tokens / 1M (50%)");
  expect(formatContextUsage(999, 0)).toBe("~999 tokens (estimated)");
  expect(formatContextCompact(1234, 100_000)).toBe("ctx 1%");
  expect(formatContextCompact(85_000, 100_000)).toBe("ctx 85%");
  expect(formatContextCompact(120_000, 100_000)).toBe("ctx 100%");
  expect(formatContextCompact(1234)).toBe("ctx ~1.2K");
  expect(formatContextCompact(0, 0)).toBe("ctx ~0");
  expect(contextUsageTone(84_499, 100_000)).toBeUndefined();
  expect(contextUsageTone(84_500, 100_000)).toBe("warn");
  expect(contextUsageTone(85_000, 100_000)).toBe("warn");
  expect(contextUsageTone(94_499, 100_000)).toBe("warn");
  expect(contextUsageTone(94_500, 100_000)).toBe("err");
  expect(contextUsageTone(95_000, 100_000)).toBe("err");
  expect(contextUsageTone(120_000, 100_000)).toBe("err");
  expect(contextUsageTone(-5, 100_000)).toBeUndefined();
  expect(contextUsageTone(99, undefined)).toBeUndefined();
  expect(contextUsageTone(99, 0)).toBeUndefined();
  expect(contextUsageTone(99, -1)).toBeUndefined();
  expect(contextUsageTone(99, Number.NaN)).toBeUndefined();
  expect(contextUsageTone(99, Number.POSITIVE_INFINITY)).toBeUndefined();
  for (const limit of [1_000, 9_999, 123_456]) {
    const atThreshold = limit * 0.85;
    expect(contextUsageTone(atThreshold, limit)).toBe("warn");
    expect(shouldAutoCompact(atThreshold, limit, 5, true)).toBe(true);
  }
});

test("auto-compact triggers only with a known limit, >4 messages and >=85% usage", () => {
  expect(shouldAutoCompact(850, 1000, 5)).toBe(true);
  expect(shouldAutoCompact(849, 1000, 5)).toBe(false);
  expect(shouldAutoCompact(900, 1000, 4)).toBe(false);
  expect(shouldAutoCompact(900, undefined, 10)).toBe(false);
  expect(shouldAutoCompact(900, 1000, 10, false)).toBe(false);
  expect(hasCompactableHistory([{ role: "user" }, { role: "assistant" }])).toBe(false);
  expect(hasCompactableHistory([{ role: "user" }, { role: "assistant" }, { role: "user" }])).toBe(true);
});
