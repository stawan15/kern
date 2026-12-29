import { expect, test } from "bun:test";
import { displayWidth } from "../src/terminal/ansi.ts";
import { renderSideBySideDiff } from "../src/terminal/diff-view.ts";
import { HERO_CAT, PIXEL_FONT, renderHeroLines } from "../src/terminal/hero.ts";
import {
  createStyle,
  DEFAULT_THEME,
  DEFAULT_THEME_CHOICE,
  parseThemeChoice,
  parseThemeName,
  resolveThemeChoice,
  THEME_CHOICES,
  THEME_NAMES,
  themeHasBackground,
  themeLabel,
} from "../src/terminal/style.ts";
import {
  applyTurnEvent,
  questionViewportHeight,
  renderTuiFrame,
  TuiModel,
  type TuiFrameOptions,
} from "../src/terminal/tui.ts";
import { buildSideBySideDiff } from "../src/tools/diff.ts";
import { VERSION } from "../src/version.ts";

const heroInfo = {
  version: VERSION,
  model: "opencode-go/deepseek-v4.1-flash",
  mode: "auto",
  cwd: "/Users/you/kern",
  effort: "high" as const,
};

const sakuraInfo = {
  ...heroInfo,
  context: "ctx 30%",
  contextUsed: 39_000,
  contextLimit: 128_000,
  cache: "cache 84%",
};

function sakuraOptions(
  model: TuiModel,
  style: TuiFrameOptions["style"],
  overrides: Partial<TuiFrameOptions> = {},
): TuiFrameOptions {
  return {
    width: 80,
    height: 24,
    style,
    info: sakuraInfo,
    items: model.items,
    inputText: model.inputText(),
    inputCursor: model.cursor,
    busy: model.busy,
    spinner: model.spinner,
    scrollOffset: model.scrollOffset,
    hintArmed: model.hintArmed,
    ...(model.activeTool ? { activeTool: model.activeTool } : {}),
    activeToolCount: model.activeToolCount,
    ...overrides,
  };
}

function stripAnsi(value: string | undefined): string {
  return (value ?? "").replace(/\x1b\[[0-9;]*m/g, "");
}

test("theme parser, labels and palette switching", () => {
  expect(DEFAULT_THEME).toBe("pink-night");
  expect(DEFAULT_THEME_CHOICE).toBe("auto");
  expect(THEME_NAMES).toEqual(["pink-night", "sky-day", "minimal"]);
  expect(THEME_CHOICES).toEqual(["auto", "pink-night", "sky-day", "minimal"]);
  expect(parseThemeChoice("auto")).toBe("auto");
  expect(parseThemeChoice("system")).toBe("auto");
  expect(parseThemeChoice("pink-night")).toBe("pink-night");
  expect(parseThemeChoice("bogus")).toBeNull();
  expect(resolveThemeChoice("auto", "dark")).toBe("pink-night");
  expect(resolveThemeChoice("auto", "light")).toBe("sky-day");
  expect(resolveThemeChoice("minimal", "dark")).toBe("minimal");
  expect(resolveThemeChoice("minimal", "light")).toBe("minimal");
  expect(parseThemeName("pink-night")).toBe("pink-night");
  expect(parseThemeName("PINK")).toBe("pink-night");
  expect(parseThemeName("night")).toBe("pink-night");
  expect(parseThemeName("sky-day")).toBe("sky-day");
  expect(parseThemeName("light")).toBe("sky-day");
  expect(parseThemeName("sage")).toBe("minimal");
  expect(parseThemeName("bogus")).toBeNull();
  expect(parseThemeName(" ")).toBeNull();
  expect(themeLabel("pink-night")).toBe("SAKURA · NIGHT");
  expect(themeLabel("sky-day")).toBe("SAKURA · DAY");
  expect(themeLabel("minimal")).toBe("SAGE · MINIMAL");
  expect(themeHasBackground("pink-night")).toBe(true);
  expect(themeHasBackground("sky-day")).toBe(true);
  expect(themeHasBackground("minimal")).toBe(false);

  const style = createStyle(true, true, "minimal");
  expect(style.theme).toBe("minimal");
  expect(style.brand("K")).toBe("\x1b[38;2;148;196;176mK\x1b[0m");
  style.setTheme("pink-night");
  expect(style.theme).toBe("pink-night");
  expect(style.brand("K")).toBe("\x1b[38;2;255;121;188mK\x1b[0m");
  expect(style.info("W")).toBe("\x1b[38;2;105;155;255mW\x1b[0m");
  expect(style.diffAdded("A")).toContain("\x1b[38;2;161;235;192;48;2;27;58;43m");
  style.setTheme("sky-day");
  expect(style.brand("K")).toBe("\x1b[38;2;45;94;197mK\x1b[0m");
  expect(style.err("E")).toBe("\x1b[38;2;196;58;88mE\x1b[0m");

  const plainStyle = createStyle(false, false, "pink-night");
  expect(plainStyle.brand("K")).toBe("K");
  expect(plainStyle.paintLine("hello")).toBe("hello");

  style.setTheme("pink-night");
  const painted = style.paintLine("\x1b[38;2;255;121;188mK\x1b[0m tail");
  expect(painted.startsWith("\x1b[38;2;239;222;232;48;2;21;15;24m")).toBe(true);
  expect(painted).toContain("\x1b[0m\x1b[38;2;239;222;232;48;2;21;15;24m tail");
  expect(painted).not.toContain("\x1b[48;2;21;15;24m\x1b[0m");

  style.setTheme("sky-day");
  const day = style.paintLine("x");
  expect(day).toContain("48;2;249;249;253m");

  const sixteen = createStyle(true, false, "pink-night");
  expect(sixteen.brand("K")).toBe("\x1b[95mK\x1b[0m");
  expect(sixteen.diffAdded("A")).toBe("\x1b[42;30mA\x1b[0m");
  expect(sixteen.paintLine("x")).toBe("x");

  style.setTheme("pink-night");
  expect(style.pixel(undefined, undefined)).toBe(" ");
  expect(style.pixel([1, 2, 3], undefined)).toBe(
    "\x1b[38;2;1;2;3;48;2;21;15;24m▀\x1b[0m",
  );
  expect(style.pixel(undefined, [4, 5, 6])).toBe(
    "\x1b[38;2;4;5;6;48;2;21;15;24m▄\x1b[0m",
  );
  expect(style.pixel([7, 8, 9], [10, 11, 12])).toBe(
    "\x1b[38;2;7;8;9;48;2;10;11;12m▀\x1b[0m",
  );
  expect(style.pixel([7, 8, 9], [7, 8, 9])).toBe("\x1b[38;2;7;8;9m█\x1b[0m");
});

test("hero renders responsive pixel cat and readable KERN HARNESS blocks without overflow", () => {
  const pixelStyle = createStyle(true, true, "pink-night");
  const full = renderHeroLines(heroInfo, 100, pixelStyle, 40);
  const fullPlain = stripAnsi(full.join("\n"));
  expect(fullPlain).toContain("Explore the uncharted!");
  expect(fullPlain).toContain("opencode-go/deepseek-v4.1-flash · effort high");
  expect(fullPlain).toContain("/Users/you/kern");
  expect(fullPlain).toContain("Tip: type /help");
  expect(fullPlain).toMatch(/[▀▄█]/);
  expect(full.join("\n")).toContain("38;2;255;166;102");
  expect(full.join("\n")).toContain("38;2;255;196;140");
  expect(full.join("\n")).toContain("38;2;255;244;224");
  expect(full.join("\n")).toContain("255;140;170");
  expect(full.join("\n")).toContain("38;2;255;121;188");
  for (const line of full) expect(displayWidth(line)).toBeLessThanOrEqual(100);

  const medium = renderHeroLines(heroInfo, 80, pixelStyle, 13);
  expect(medium.length).toBeLessThan(full.length);
  expect(stripAnsi(medium.join("\n"))).toContain("Explore the uncharted!");
  expect(stripAnsi(medium.join("\n"))).toMatch(/[▀▄█]/);

  // Right wordmark column starts at margin(2)+cat(20)+gap(2)=24 on every pixel row.
  for (const lines of [medium.slice(0, 8), full.slice(0, 11)]) {
    for (const line of lines) {
      const plain = stripAnsi(line);
      if (plain.length <= 24) continue;
      expect(plain.slice(0, 2)).toBe("  ");
      expect(plain.slice(22, 24)).toBe("  ");
      expect(plain[24]).not.toBe(" ");
    }
  }

  const compact = renderHeroLines(heroInfo, 40, pixelStyle, 11);
  const compactPlain = stripAnsi(compact.join("\n"));
  expect(compactPlain).toContain(`KERN ${VERSION}`);
  expect(compactPlain).toContain("Explore the uncharted!");
  expect(compactPlain).not.toMatch(/[█▀▄]/);

  const plainStyle = createStyle(false, false, "pink-night");
  const plainCompact = renderHeroLines(heroInfo, 100, plainStyle, 40);
  expect(plainCompact.join("\n")).toContain(`KERN ${VERSION}`);
  expect(plainCompact.join("\n")).not.toContain("\x1b");

  for (const width of [20, 40, 54, 55, 58, 62, 78, 79, 80, 120]) {
    for (const height of [5, 12, 13, 15, 16, 24, 32]) {
      for (const style of [pixelStyle, plainStyle, createStyle(true, false, "pink-night")]) {
        for (const line of renderHeroLines(heroInfo, width, style, height)) {
          expect(displayWidth(line)).toBeLessThanOrEqual(width);
        }
      }
    }
  }

  const day = renderHeroLines(heroInfo, 100, createStyle(true, true, "sky-day"), 40)
    .join("\n");
  expect(day).toContain("38;2;45;94;197");

  // Art integrity: every glyph is 7x9, and the cat is a symmetric 20x16 sprite.
  expect(Object.keys(PIXEL_FONT).sort()).toEqual(["A", "E", "H", "K", "N", "R", "S"]);
  for (const glyph of Object.values(PIXEL_FONT)) {
    expect(glyph).toHaveLength(9);
    for (const row of glyph) {
      expect(row).toHaveLength(7);
      expect(row).toMatch(/^[#.]+$/);
    }
  }
  expect(HERO_CAT).toHaveLength(16);
  for (const row of HERO_CAT) {
    expect(row).toHaveLength(20);
    expect(row).toBe([...row].reverse().join(""));
  }
  // N keeps a continuous right stem (no transparent notch at row 5).
  expect(PIXEL_FONT.N?.[5]).toBe("##..###");

  // Exact breakpoints: medium at width 55/rows 13, full at width 79/rows 16.
  expect(stripAnsi(renderHeroLines(heroInfo, 54, pixelStyle, 40).join("\n"))).toContain(
    `KERN ${VERSION}`,
  );
  expect(stripAnsi(renderHeroLines(heroInfo, 55, pixelStyle, 13).join("\n"))).toMatch(
    /[▀▄█]/,
  );
  const mediumWidth = renderHeroLines(heroInfo, 78, pixelStyle, 40);
  const fullAtBreakpoint = renderHeroLines(heroInfo, 79, pixelStyle, 16);
  expect(mediumWidth).toHaveLength(13);
  expect(fullAtBreakpoint).toHaveLength(16);
  expect(fullAtBreakpoint.length).toBeGreaterThan(mediumWidth.length);
  for (const line of fullAtBreakpoint) expect(displayWidth(line)).toBeLessThanOrEqual(79);
  const mediumRows = renderHeroLines(heroInfo, 100, pixelStyle, 15);
  expect(full.length).toBeGreaterThan(mediumRows.length);
  expect(fullAtBreakpoint.length).toBeGreaterThan(
    renderHeroLines(heroInfo, 79, pixelStyle, 15).length,
  );

  // 16-color/plain fallback never emits half-block art, and minimal (no bg) stays compact.
  const sixteen = createStyle(true, false, "pink-night");
  const sixteenHero = renderHeroLines(heroInfo, 100, sixteen, 40).join("\n");
  expect(stripAnsi(sixteenHero)).toContain(`KERN ${VERSION}`);
  expect(stripAnsi(sixteenHero)).not.toMatch(/[▀▄█]/);
  const minimalTrue = renderHeroLines(heroInfo, 100, createStyle(true, true, "minimal"), 40).join(
    "\n",
  );
  expect(stripAnsi(minimalTrue)).toContain(`KERN ${VERSION}`);
  expect(stripAnsi(minimalTrue)).not.toMatch(/[▀▄█]/);

  // paintLine must re-open the theme background after every reset in pixel art.
  const open = "\x1b[38;2;239;222;232;48;2;21;15;24m";
  for (const line of full) {
    const painted = pixelStyle.paintLine(line);
    expect(painted.replaceAll(`\x1b[0m${open}`, "")).not.toContain("\x1b[0m");
  }
});

test("side-by-side diff rendering pairs removed and added lines and falls back narrowly", () => {
  const diff = buildSideBySideDiff(
    "src/a.ts",
    "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n",
    "const alpha = 1;\nconst BETA = 20;\nconst gamma = 3;\nextra();\n",
  );
  expect(diff.added).toBe(2);
  expect(diff.removed).toBe(1);
  expect(diff.rows.some((row) => row.left?.text === "const beta = 2;" && row.right?.text === "const BETA = 20;")).toBe(true);

  const plain = createStyle(false, false, "pink-night");
  const wide = renderSideBySideDiff(diff, 76, plain);
  expect(wide.join("\n")).toContain("│");
  expect(wide.join("\n")).toContain("const beta = 2;");
  expect(wide.join("\n")).toContain("const BETA = 20;");
  expect(wide.join("\n")).toContain("2 - const beta = 2;");
  expect(wide.join("\n")).toContain("2 + const BETA = 20;");
  for (const line of wide) expect(displayWidth(line)).toBeLessThanOrEqual(76);

  const narrow = renderSideBySideDiff(diff, 36, plain);
  expect(narrow.join("\n")).not.toContain("│");
  expect(narrow.join("\n")).toContain("2 - const beta = 2;");
  expect(narrow.join("\n")).toContain("2 + const BETA = 20;");
  for (const line of narrow) expect(displayWidth(line)).toBeLessThanOrEqual(36);

  const colored = renderSideBySideDiff(diff, 76, createStyle(true, true, "sky-day"));
  const coloredText = colored.join("\n");
  expect(coloredText).toContain("\x1b[38;2;163;45;75;48;2;251;226;233m");
  expect(coloredText).toContain("\x1b[38;2;26;112;66;48;2;223;244;232m");
});

test("diff builder handles new files, distant changes, gaps and output caps", () => {
  const added = buildSideBySideDiff("new.ts", "", "one\ntwo\n");
  expect(added).toMatchObject({ path: "new.ts", added: 2, removed: 0, truncated: false });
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
  expect(distant.rows.some((row) => row.left?.text === "changed-top" || row.right?.text === "changed-top")).toBe(true);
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
  expect(massive.rows.some((row) => row.left?.kind === "del" && row.left.text === "old-massive-0")).toBe(true);
  expect(massive.rows.some((row) => row.right?.kind === "add" && row.right.text === "new-massive-0")).toBe(true);
  expect(massive.rows.length).toBeLessThanOrEqual(81);
});

test("sakura frame paints pink-night hero, rounded input, progress bar and footer", () => {
  const model = new TuiModel();
  const style = createStyle(false, false, "pink-night");
  const frame = renderTuiFrame(sakuraOptions(model, style));
  expect(frame.lines).toHaveLength(24);
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);
  const text = frame.lines.join("\n");
  expect(frame.lines[0]).toContain(`>_ kern ${VERSION}`);
  expect(frame.lines[0]).toContain("● SAKURA · NIGHT");
  expect(text).toContain("Explore the uncharted!");
  expect(text).toContain(`KERN ${VERSION}`);
  expect(text).toContain("Tip: type /help");
  expect(text).toContain("Try: explain this repo");
  expect(text).toContain("╭");
  expect(text).toContain("╰");
  expect(text).toContain("Type a task, or / for commands...");
  expect(text).toContain("█");
  expect(text).toContain("░");
  expect(text).toContain("39k/128k 30.5%");
  expect(frame.lines[23]).toContain("opencode-go/deepseek-v4.1-flash");
  expect(frame.lines[23]).toContain("effort high");
  expect(frame.lines[23]).toContain("cache 84%");
  expect(frame.lines[23]).toContain("ctx 30%");
  expect(frame.cursorVisible).toBe(true);
  expect(frame.cursorRow).toBeGreaterThan(15);
  expect(frame.cursorCol).toBeLessThan(80);
  expect(frame.transcriptHeight).toBeGreaterThan(0);
});

test("sakura sky-day uses its own palette and minimal remains switchable", () => {
  const model = new TuiModel();
  const style = createStyle(true, true, "sky-day");
  const frame = renderTuiFrame(sakuraOptions(model, style));
  const joined = frame.lines.join("\n");
  expect(stripAnsi(frame.lines[0])).toContain("● SAKURA · DAY");
  expect(joined).toContain("38;2;45;94;197m");
  expect(joined).toContain("Explore the uncharted!");
  expect(joined).not.toContain("SAKURA · NIGHT");

  style.setTheme("minimal");
  const minimal = renderTuiFrame(sakuraOptions(model, style));
  expect(stripAnsi(minimal.lines[0])).toBe(`  >_ kern ${VERSION}`);
  expect(minimal.lines.join("\n")).not.toContain("Explore the uncharted!");
  expect(stripAnsi(minimal.lines[20])).toBe("─".repeat(80));
});

test("sakura frame renders busy thinking status, retries, scrolling and compact input", () => {
  const model = new TuiModel();
  model.pushItem({ kind: "user", text: "run the tests" });
  model.setInput("hello");
  model.busy = true;
  model.activeTool = { name: "bash", target: "bun test" };
  const style = createStyle(false, false, "pink-night");
  const busy = renderTuiFrame(sakuraOptions(model, style, { busy: true, busyElapsedMs: 2300 }));
  const busyText = busy.lines.join("\n");
  expect(busyText).toContain("Thinking");
  expect(busyText).toContain("bash bun test");
  expect(busyText).toContain("ctrl+c interrupt");
  expect(busy.lines[23]).toContain("bash running...");
  expect(busy.lines[23]).toContain("2.3s");
  expect(busy.cursorVisible).toBe(false);

  model.busy = false;
  model.setInput("x".repeat(200));
  const narrow = renderTuiFrame(sakuraOptions(model, style, { width: 40, height: 12 }));
  for (const line of narrow.lines) expect(displayWidth(line)).toBeLessThanOrEqual(40);
  expect(narrow.lines.join("\n")).toContain(`KERN ${VERSION}`);
  expect(narrow.lines.join("\n")).toContain("╭");
  expect(narrow.cursorCol).toBeLessThan(40);
});

test("sakura tool cards render side-by-side edit diffs and carry TL event diffs", () => {
  const diff = buildSideBySideDiff(
    "src/a.ts",
    "one\ntwo\nthree\n",
    "one\nTWO\nthree\n",
  );
  const model = new TuiModel();
  const state: { assistant?: Extract<(typeof model.items)[number], { kind: "assistant" }> } = {};
  applyTurnEvent(
    model,
    {
      type: "tool",
      display: { name: "edit", target: "src/a.ts", detail: "+1 -1", ok: true, durationMs: 1000 },
      diff,
    },
    state,
  );
  expect(model.items[0]).toMatchObject({ kind: "tool", diff });

  const style = createStyle(false, false, "pink-night");
  const frame = renderTuiFrame(sakuraOptions(model, style, { width: 90, height: 32 }));
  const text = frame.lines.join("\n");
  expect(text).toContain("src/a.ts");
  expect(text).toContain("(+1 -1)");
  expect(text).toContain("│");
  expect(text).toContain("2 - two");
  expect(text).toContain("2 + TWO");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(90);

  const narrow = renderTuiFrame(sakuraOptions(model, style, { width: 48, height: 32 }));
  const narrowText = narrow.lines.join("\n");
  expect(narrowText).toContain("2 - two");
  expect(narrowText).toContain("2 + TWO");
  const narrowDiffLine = narrow.lines.find((line) => line.includes("2 - two")) ?? "";
  expect(narrowDiffLine).not.toContain("│");
  for (const line of narrow.lines) expect(displayWidth(line)).toBeLessThanOrEqual(48);

  const colored = renderTuiFrame(
    sakuraOptions(model, createStyle(true, true, "pink-night"), { width: 90, height: 32 }),
  );
  expect(colored.lines.join("\n")).toContain("48;2;64;31;44m");
  expect(colored.lines.join("\n")).toContain("48;2;27;58;43m");
});

test("diff rendering sanitizes terminal escapes and expands tabs without overflow", () => {
  const diff = buildSideBySideDiff(
    "evil.txt",
    "safe\tline\n\x1b[31mred\x1b[0m\x1b]52;c;ZXZpbA==\x07bad\n",
    "safe\tline\n\x1b[32mgreen\x1b[0m\x1b]0;title\x07good\n",
  );
  const plain = createStyle(false, false, "pink-night");
  for (const width of [76, 36, 20]) {
    const lines = renderSideBySideDiff(diff, width, plain);
    const joined = lines.join("\n");
    expect(joined).not.toContain("\x1b");
    expect(joined).not.toContain("\x07");
    expect(joined).toContain("safe    line");
    expect(joined).toContain("red");
    expect(joined).toContain("green");
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
  }
  const colored = renderSideBySideDiff(diff, 76, createStyle(true, true, "pink-night"));
  expect(colored.join("\n")).not.toContain("\x1b[31m");
  expect(colored.join("\n")).not.toContain("\x1b]52");
});

test("sakura frames stay in bounds with long busy targets, receipts, tool headers and context", () => {
  const style = createStyle(true, true, "pink-night");
  const model = new TuiModel();
  model.pushItem({ kind: "user", text: "run the long command" });
  model.busy = true;
  model.activeTool = { name: "bash", target: "very-long-command-".repeat(20) };
  model.activeToolCount = 3;
  for (const width of [40, 80]) {
    const frame = renderTuiFrame(
      sakuraOptions(model, style, {
        width,
        height: 16,
        busy: true,
        busyElapsedMs: 12_300,
      }),
    );
    for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
    expect(frame.lines.join("\n")).toContain("Thinking");
  }

  const longModel = new TuiModel();
  longModel.items = [
    {
      kind: "receipt",
      receipt: {
        durationMs: 123_000,
        tools: 1234,
        usage: { inputTokens: 123_456_789, outputTokens: 9_876_543 },
      },
    },
    {
      kind: "tool",
      display: {
        name: "edit",
        target: "src/" + "very-long-directory/".repeat(15) + "file.ts",
        detail: "+12345 -67890",
        ok: true,
        durationMs: 98_765,
      },
      diff: buildSideBySideDiff("src/a.ts", "old line\n", "new line\n"),
    },
  ];
  for (const width of [40, 80]) {
    const frame = renderTuiFrame(
      sakuraOptions(longModel, style, {
        width,
        height: 30,
        info: {
          ...sakuraInfo,
          context: "ctx 123456789012345678901234567890% extra",
          contextUsed: 123_456_789,
          contextLimit: 987_654_321,
        },
      }),
    );
    for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
  }
  // Styled tool header truncation must keep valid ANSI sequences at narrow widths.
  const narrowHeader = renderTuiFrame(
    sakuraOptions(longModel, style, { width: 40, height: 20, items: longModel.items.slice(1) }),
  );
  const headerLine = narrowHeader.lines.find((line) => line.includes("src/")) ?? "";
  expect(displayWidth(headerLine)).toBeLessThanOrEqual(40);
  expect((headerLine.match(/\x1b\[/g) ?? []).length).toBeGreaterThan(0);
  expect(headerLine.endsWith("\x1b[0m") || headerLine.includes("\x1b[0m")).toBe(true);
});

test("sakura menu keeps validation error rows visible at short heights", () => {
  const style = createStyle(false, false, "pink-night");
  const model = new TuiModel();
  const frame = renderTuiFrame(
    sakuraOptions(model, style, {
      width: 50,
      height: 7,
      menu: {
        lines: ["header", "row-1", "error: invalid base URL"],
        focus: 0,
        errorLine: 2,
        hint: "enter save · esc close",
      },
    }),
  );
  expect(frame.lines.join("\n")).toContain("error: invalid base URL");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(50);
});

test("sakura question viewport matches frame height and does not re-window panel lines", () => {
  const style = createStyle(false, false, "pink-night");
  const model = new TuiModel();
  for (const height of [5, 6, 7, 8, 9, 10, 24]) {
    for (const hasUsage of [false, true]) {
      const frame = renderTuiFrame(
        sakuraOptions(model, style, {
          width: 60,
          height,
          ...(hasUsage ? { info: { ...sakuraInfo, usage: "Go 5h 2%" } } : {}),
        }),
      );
      expect(frame.transcriptHeight).toBe(questionViewportHeight(height, hasUsage, "pink-night"));
    }
  }
  const height = 24;
  const question = {
    lines: ["top question", "bottom option"],
    focus: 1,
    hint: "up/down move",
  };
  const frame = renderTuiFrame(sakuraOptions(model, style, { width: 80, height, question }));
  expect(frame.lines.join("\n")).toContain("top question");
  expect(frame.lines.join("\n")).toContain("bottom option");
});

test("sakura keeps assistant code fence state across separate items", () => {
  const style = createStyle(false, false, "pink-night");
  const model = new TuiModel();
  model.items = [
    { kind: "assistant", text: "```diff\n-old value\n" },
    { kind: "tool", display: { name: "read", target: "a.ts", detail: "1 line", ok: true, durationMs: 1 } },
    { kind: "assistant", text: "+new value\n```\nDone" },
  ];
  const frame = renderTuiFrame(sakuraOptions(model, style, { width: 80, height: 40 }));
  const text = frame.lines.join("\n");
  expect(text).toContain("+new value");
  expect(text).not.toContain("```");
});

test("sakura tool headers sanitize malicious tool names and details", () => {
  const style = createStyle(false, false, "pink-night");
  const model = new TuiModel();
  model.items = [
    {
      kind: "tool",
      display: {
        name: "evil\x1b]52;c;ZXZpbA==\x07\x1b[31mname",
        target: "a.txt",
        detail: "bad\x1b]0;title\x07detail",
        ok: true,
        durationMs: 1,
      },
    },
  ];
  const frame = renderTuiFrame(sakuraOptions(model, style, { width: 80, height: 20 }));
  const joined = frame.lines.join("\n");
  expect(joined).not.toContain("\x1b");
  expect(joined).not.toContain("\x07");
  expect(joined).toContain("evilname(a.txt)");
  expect(joined).toContain("baddetail");
  for (const line of frame.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);
});

test("sakura context row hides unknown-limit bars and handles non-finite context", () => {
  const model = new TuiModel();
  const style = createStyle(false, false, "pink-night");
  const unknown = renderTuiFrame(
    sakuraOptions(model, style, {
      info: { ...heroInfo, context: "ctx ~39k", contextUsed: 39_000 },
    }),
  );
  const progressUnknown = unknown.lines.at(-2) ?? "";
  expect(progressUnknown).toContain("Context: ~39k · estimated");
  expect(progressUnknown).not.toContain("█");
  expect(progressUnknown).not.toContain("░");
  expect(progressUnknown).not.toContain("NaN");
  expect(unknown.lines.at(-1)).toContain("ctx ~39k");

  for (const limit of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
    const frame = renderTuiFrame(
      sakuraOptions(model, style, {
        info: { ...heroInfo, context: "ctx ~39k", contextUsed: 39_000, contextLimit: limit },
      }),
    );
    const line = frame.lines.at(-2) ?? "";
    expect(line).toContain("Context: ~39k · estimated");
    expect(line).not.toContain("NaN");
    expect(line).not.toContain("Infinity");
    expect(line).not.toContain("█");
    for (const row of frame.lines) expect(displayWidth(row)).toBeLessThanOrEqual(80);
  }

  const badUsed = renderTuiFrame(
    sakuraOptions(model, style, {
      info: {
        ...heroInfo,
        context: "ctx ~39k",
        contextUsed: Number.NaN,
        contextLimit: 128_000,
      },
    }),
  );
  expect(badUsed.lines.at(-2)).toContain("Context: ~39k · estimated");
  expect(badUsed.lines.join("\n")).not.toContain("NaN");
});
