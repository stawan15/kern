import { sanitizeTerminalText } from "../util/format.ts";
import { truncateToWidth } from "./ansi.ts";
import { themeColors, themeHasBackground, type Rgb, type Style } from "./style.ts";

export interface HeroInfo {
  version: string;
  model: string;
  mode: string;
  cwd: string;
  effort?: string;
}

const MARGIN = " ".repeat(2);

// 5x7 square-pixel uppercase glyphs (rendered as half-block cells).
const PIXEL_FONT: Record<string, readonly string[]> = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  N: ["10001", "11001", "10101", "10101", "10011", "10001", "10001"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
};

// 24x14 square-pixel whale: # body, o belly, e eye, . transparent.
const WHALE: readonly string[] = [
  "................##..##..",
  "...............###.###..",
  "....########...#######..",
  "..############..######..",
  ".#############..#####...",
  "###e###########.#####...",
  "#####################...",
  "#####################...",
  "#####oooooo###########..",
  "####ooooooooo#########..",
  ".###ooooooooo########...",
  "..####ooooooo#######....",
  "....###############.....",
  "......###########.......",
];
const WHALE_WIDTH = Math.max(...WHALE.map((row) => row.length));
const WHALE_BODY: Rgb = [91, 140, 255];
const WHALE_BODY_TOP: Rgb = [126, 176, 255];
const WHALE_BELLY: Rgb = [235, 244, 255];
const WHALE_EYE: Rgb = [32, 52, 132];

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
  const rows = ["", "", "", "", "", "", ""];
  let first = true;
  for (const char of word) {
    const glyph = PIXEL_FONT[char];
    if (!glyph) continue;
    for (let row = 0; row < 7; row++) {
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

function renderWhale(style: Style): string[] {
  return renderPixelGrid(WHALE, WHALE_WIDTH, style, (char, y) => {
    if (char === "#") return y <= 3 ? WHALE_BODY_TOP : WHALE_BODY;
    if (char === "o") return WHALE_BELLY;
    if (char === "e") return WHALE_EYE;
    return undefined;
  });
}

function renderWord(word: string, style: Style, second = false): string[] {
  const { brand, accent } = themeColors(style.theme);
  const grid = pixelWordGrid(word);
  const width = grid[0]?.length ?? 0;
  return renderPixelGrid(grid, width, style, (char, y) => {
    if (char !== "1") return undefined;
    const t = second ? 0.55 + (y / 6) * 0.4 : 0.1 + (y / 6) * 0.35;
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
    style.enabled && style.truecolor && themeHasBackground(style.theme) && width >= 54 && rows >= 12;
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

  const full = width >= 69 && rows >= 14;
  const whale = renderWhale(style);
  const kern = renderWord("KERN", style, false);
  const harness = full ? renderWord("HARNESS", style, true) : [];
  const rightRows = full ? [...kern, "", ...harness] : kern;
  const blockHeight = Math.max(whale.length, rightRows.length);
  const whaleOffset = Math.floor((blockHeight - whale.length) / 2);
  const rightOffset = Math.floor((blockHeight - rightRows.length) / 2);
  const out: string[] = [];
  for (let row = 0; row < blockHeight; row++) {
    const whaleIndex = row - whaleOffset;
    const left = whaleIndex >= 0 && whaleIndex < whale.length ? whale[whaleIndex]! : "";
    const rightIndex = row - rightOffset;
    const right = rightIndex >= 0 && rightIndex < rightRows.length ? rightRows[rightIndex]! : "";
    if (left && right) {
      out.push(`${MARGIN}${left}  ${right}`);
    } else if (left) {
      out.push(`${MARGIN}${left}`);
    } else if (right) {
      out.push(`${MARGIN}${" ".repeat(WHALE_WIDTH)}  ${right}`);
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
