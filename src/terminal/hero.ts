import { sanitizeTerminalText } from "../util/format.ts";
import { displayWidth, truncateToWidth } from "./ansi.ts";
import { themeColors, themeHasBackground, type Rgb, type Style } from "./style.ts";

export interface HeroInfo {
  version: string;
  model: string;
  mode: string;
  cwd: string;
  effort?: string;
}

const MARGIN = " ".repeat(2);

// 7x9 bold square-pixel uppercase glyphs (rendered as half-block cells).
export const PIXEL_FONT: Record<string, readonly string[]> = {
  A: ["..###..", ".#####.", "##...##", "##...##", "#######", "##...##", "##...##", "##...##", "##...##"],
  E: ["#######", "#######", "##.....", "##.....", "######.", "######.", "##.....", "##.....", "#######"],
  H: ["##...##", "##...##", "##...##", "##...##", "#######", "#######", "##...##", "##...##", "##...##"],
  K: ["##...##", "##..##.", "##.##..", "####...", "###....", "####...", "##.##..", "##..##.", "##...##"],
  N: ["##...##", "###..##", "###..##", "##.#.##", "##.#.##", "##..###", "##..###", "##...##", "##...##"],
  R: ["######.", "##...##", "##...##", "##...##", "######.", "#####..", "##.##..", "##..##.", "##...##"],
  S: [".#####.", "##...##", "##.....", "##.....", ".#####.", ".....##", ".....##", "##...##", ".#####."],
};

// 20x16 pixel cat: # fur, o cream belly/muzzle, e eye, p pink nose, . transparent.
export const HERO_CAT: readonly string[] = [
  ".###............###.",
  "#####..........#####",
  "#######......#######",
  ".##################.",
  ".##################.",
  ".####e########e####.",
  ".#####oooooooo#####.",
  ".######ooppoo######.",
  "..####oooooooo####..",
  ".##################.",
  ".##################.",
  "..####oooooooo####..",
  "..####oooooooo####..",
  "..####oooooooo####..",
  "..#####oooooo#####..",
  "....############....",
];
const CAT_WIDTH = Math.max(...HERO_CAT.map((row) => row.length));
const CAT_FUR: Rgb = [255, 166, 102];
const CAT_FUR_LIGHT: Rgb = [255, 196, 140];
const CAT_CREAM: Rgb = [255, 244, 224];
const CAT_EYE: Rgb = [45, 30, 45];
const CAT_PINK: Rgb = [255, 140, 170];

function clean(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/g, " ").trim();
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  const clamped = Math.max(0, Math.min(1, t));
  return [
    Math.round(a[0] + (b[0] - a[0]) * clamped),
    Math.round(a[1] + (b[1] - a[1]) * clamped),
    Math.round(a[2] + (b[2] - a[2]) * clamped),
  ];
}

function pixelWordGrid(word: string): string[] {
  const rows = ["", "", "", "", "", "", "", "", ""];
  let first = true;
  for (const char of word) {
    const glyph = PIXEL_FONT[char];
    if (!glyph) continue;
    for (let row = 0; row < 9; row++) {
      rows[row] += `${first ? "" : "."}${glyph[row]}`;
    }
    first = false;
  }
  return rows;
}

function renderPixelGrid(
  rows: readonly string[],
  width: number,
  style: Style,
  colorAt: (char: string, y: number) => Rgb | undefined,
): string[] {
  const out: string[] = [];
  for (let y = 0; y < rows.length; y += 2) {
    let line = "";
    for (let x = 0; x < width; x++) {
      const topChar = rows[y]?.[x] ?? ".";
      const bottomChar = rows[y + 1]?.[x] ?? ".";
      line += style.pixel(colorAt(topChar, y), colorAt(bottomChar, y + 1));
    }
    out.push(line.replace(/ +$/, ""));
  }
  return out;
}

function renderCat(style: Style): string[] {
  return renderPixelGrid(HERO_CAT, CAT_WIDTH, style, (char, y) => {
    if (char === "#") return y <= 2 ? CAT_FUR_LIGHT : CAT_FUR;
    if (char === "o") return CAT_CREAM;
    if (char === "e") return CAT_EYE;
    if (char === "p") return CAT_PINK;
    return undefined;
  });
}

function renderWord(word: string, style: Style, second = false): string[] {
  const { brand, accent } = themeColors(style.theme);
  const grid = pixelWordGrid(word);
  const width = grid[0]?.length ?? 0;
  return renderPixelGrid(grid, width, style, (char, y) => {
    if (char !== "#") return undefined;
    const t = second ? 0.55 + (y / 8) * 0.4 : (y / 8) * 0.35;
    return mix(brand, accent, t);
  });
}

interface HeroMeta {
  plain: string;
  paint: (value: string) => string;
}

/** Renders the startup hero; pixel art requires truecolor, otherwise compact text. */
export function renderHeroLines(info: HeroInfo, width: number, style: Style, rows = 24): string[] {
  const inner = Math.max(1, width - 2);
  const version = clean(info.version);
  const cwd = clean(info.cwd);
  const modelPlain = `${clean(info.model)}${info.effort ? ` · effort ${clean(info.effort)}` : ""}`;
  const tipPlain = "Tip: type /help for commands · ? opens help";
  const taglinePlain = "Explore the uncharted!";

  const canPixel =
    style.enabled &&
    style.truecolor &&
    themeHasBackground(style.theme) &&
    width >= 55 &&
    rows >= 13;
  if (!canPixel) {
    const first = truncateToWidth(`KERN ${version} · ${modelPlain}`, Math.max(1, inner - 2));
    return [
      `${MARGIN}${style.brand("✦")} ${style.bold(style.accent(first))}`,
      `${MARGIN}${style.muted(truncateToWidth(cwd, inner))}`,
      `${MARGIN}${style.muted(truncateToWidth(tipPlain, inner))}`,
      `${MARGIN}${style.brand(truncateToWidth(taglinePlain, inner))}`,
      "",
    ];
  }

  const full = width >= 79 && rows >= 16;
  const cat = renderCat(style);
  const kern = renderWord("KERN", style, false);
  const harness = full ? renderWord("HARNESS", style, true) : [];
  const rightRows = full ? [...kern, "", ...harness] : kern;
  const blockHeight = Math.max(cat.length, rightRows.length);
  const catOffset = Math.floor((blockHeight - cat.length) / 2);
  const rightOffset = Math.floor((blockHeight - rightRows.length) / 2);
  const out: string[] = [];
  for (let row = 0; row < blockHeight; row++) {
    const catIndex = row - catOffset;
    const left = catIndex >= 0 && catIndex < cat.length ? cat[catIndex]! : "";
    const rightIndex = row - rightOffset;
    const right = rightIndex >= 0 && rightIndex < rightRows.length ? rightRows[rightIndex]! : "";
    if (left && right) {
      const pad = " ".repeat(Math.max(0, CAT_WIDTH - displayWidth(left)));
      out.push(`${MARGIN}${left}${pad}  ${right}`);
    } else if (left) {
      out.push(`${MARGIN}${left}`);
    } else if (right) {
      out.push(`${MARGIN}${" ".repeat(CAT_WIDTH)}  ${right}`);
    } else {
      out.push("");
    }
  }

  const meta: HeroMeta[] = [
    { plain: modelPlain, paint: (value) => style.accent(value) },
    { plain: cwd, paint: (value) => style.muted(value) },
    { plain: tipPlain, paint: (value) => style.muted(value) },
    { plain: taglinePlain, paint: (value) => style.brand(value) },
  ];
  for (const item of meta) {
    out.push(`${MARGIN}${item.paint(truncateToWidth(item.plain, inner))}`);
  }
  out.push("");
  return out;
}
