import { expect, test } from "bun:test";
import { displayWidth } from "../src/terminal/ansi.ts";
import { renderSideBySideDiff } from "../src/terminal/diff-view.ts";
import { createStyle } from "../src/terminal/style.ts";
import { buildSideBySideDiff } from "../src/tools/diff.ts";

test("buildSideBySideDiff builds compact line rows with gaps, caps and new files", () => {
  const diff = buildSideBySideDiff(
    "src/a.ts",
    "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n",
    "const alpha = 1;\nconst BETA = 20;\nconst gamma = 3;\nextra();\n",
  );
  expect(diff).toMatchObject({ path: "src/a.ts", added: 2, removed: 1, truncated: false });
  expect(
    diff.rows.some(
      (row) => row.left?.text === "const beta = 2;" && row.right?.text === "const BETA = 20;",
    ),
  ).toBe(true);

  const added = buildSideBySideDiff("new.ts", "", "one\ntwo\n");
  expect(added).toMatchObject({ added: 2, removed: 0, truncated: false });
  expect(added.rows.map((row) => row.right?.text)).toEqual(["one", "two"]);
  expect(added.rows.every((row) => row.left === undefined)).toBe(true);

  const unchanged = buildSideBySideDiff("same.ts", "one\ntwo\n", "one\ntwo\n");
  expect(unchanged.rows).toEqual([]);
  expect(unchanged).toMatchObject({ added: 0, removed: 0 });

  const manyLines = Array.from({ length: 30 }, (_, index) => `line-${String(index + 1).padStart(2, "0")}`);
  const after = [...manyLines];
  after[1] = "changed-top";
  after[28] = "changed-bottom";
  const distant = buildSideBySideDiff("long.ts", manyLines.join("\n") + "\n", after.join("\n") + "\n");
  expect(distant.rows.some((row) => row.gap === true)).toBe(true);
  expect(distant.rows.some((row) => row.right?.text === "changed-bottom")).toBe(true);

  const hugeBefore = Array.from({ length: 120 }, (_, index) => `old-${index}`).join("\n");
  const hugeAfter = Array.from({ length: 120 }, (_, index) => `new-${index}`).join("\n");
  const huge = buildSideBySideDiff("huge.ts", hugeBefore, hugeAfter);
  expect(huge.truncated).toBe(true);
  expect(huge.rows.length).toBeLessThanOrEqual(81);
  expect(huge.rows.at(-1)?.gap).toBe(true);

  const massiveBefore = Array.from({ length: 900 }, (_, index) => `old-massive-${index}`).join("\n");
  const massiveAfter = Array.from({ length: 900 }, (_, index) => `new-massive-${index}`).join("\n");
  const massive = buildSideBySideDiff("massive.ts", massiveBefore, massiveAfter);
  expect(massive).toMatchObject({ added: 900, removed: 900, truncated: true });
  expect(massive.rows.some((row) => row.left?.text === "old-massive-0")).toBe(true);
  expect(massive.rows.length).toBeLessThanOrEqual(81);
});

test("renderSideBySideDiff renders wide columns, narrow unified fallback and sanitized text", () => {
  const diff = buildSideBySideDiff(
    "src/a.ts",
    "safe\tline\nconst beta = 1;\n",
    "safe\tline\nconst BETA = 20;\nextra();\n",
  );
  const plain = createStyle(false);
  const wide = renderSideBySideDiff(diff, 76, plain);
  expect(wide.join("\n")).toContain("│");
  expect(wide.join("\n")).toContain("safe    line");
  expect(wide.join("\n")).toContain("const beta = 1;");
  expect(wide.join("\n")).toContain("const BETA = 20;");
  for (const line of wide) expect(displayWidth(line)).toBeLessThanOrEqual(76);

  const narrow = renderSideBySideDiff(diff, 36, plain);
  expect(narrow.join("\n")).not.toContain("│");
  expect(narrow.join("\n")).toContain("2 - const beta = 1;");
  expect(narrow.join("\n")).toContain("2 + const BETA = 20;");
  for (const line of narrow) expect(displayWidth(line)).toBeLessThanOrEqual(36);

  const colored = renderSideBySideDiff(diff, 76, createStyle(true, true));
  expect(colored.join("\n")).toContain("\x1b[41;97m");
  expect(colored.join("\n")).toContain("\x1b[42;30m");

  const evil = buildSideBySideDiff(
    "evil.txt",
    "x\x1b[31mred\x1b[0m\x1b]52;c;ZXZpbA==\x07\n",
    "x\x1b[32mgreen\x1b[0m\x1b]0;title\x07\n",
  );
  for (const width of [76, 36, 20]) {
    const lines = renderSideBySideDiff(evil, width, plain);
    const joined = lines.join("\n");
    expect(joined).not.toContain("\x1b");
    expect(joined).not.toContain("\x07");
    expect(joined).toContain("red");
    expect(joined).toContain("green");
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
  }
});
