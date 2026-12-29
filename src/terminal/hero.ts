import { sanitizeTerminalText } from "../util/format.ts";
import { displayWidth, truncateAnsiToWidth, truncateToWidth } from "./ansi.ts";
import type { Style } from "./style.ts";

export interface HeroInfo {
  version: string;
  model: string;
  mode: string;
  cwd: string;
  effort?: string;
}

const MARGIN = " ".repeat(2);

const PIXEL_FONT: Record<string, readonly string[]> = {
  A: [" ██ ", "█  █", "████", "█  █", "█  █"],
  E: ["████", "█   ", "███ ", "█   ", "████"],
  H: ["█  █", "█  █", "████", "█  █", "█  █"],
  K: ["█  █", "█ █ ", "██  ", "█ █ ", "█  █"],
  N: ["█  █", "██ █", "█ ██", "█  █", "█  █"],
  R: ["████", "█  █", "████", "█ █ ", "█  █"],
  S: [" ███", "█   ", " ██ ", "   █", "███ "],
};

// A small pixel whale mascot (body #, belly o) rendered with themed blocks.
const WHALE: readonly string[] = [
  "            ##  ##  ",
  "           ### ###  ",
  "      ############  ",
  "    ############### ",
  "  ##########oooo### ",
  " ##########oooooo## ",
  "  ###########oooo## ",
  "    #############   ",
];

function pixelWord(word: string): string[] {
  const rows = ["", "", "", "", ""];
  let first = true;
  for (const char of word) {
    const glyph = PIXEL_FONT[char];
    if (!glyph) continue;
    for (let row = 0; row < 5; row++) {
      rows[row] += `${first ? "" : " "}${glyph[row]}`;
    }
    first = false;
  }
  return rows;
}

function whaleRows(): string[] {
  return WHALE.slice();
}

function whaleStyled(row: string, style: Style): string {
  let out = "";
  for (const char of row) {
    if (char === "#") out += style.info("█");
    else if (char === "o") out += style.accent("█");
    else out += " ";
  }
  return out;
}

function clean(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/g, " ").trim();
}

interface HeroRow {
  text: string;
  paint: (value: string) => string;
}

function plainRow(text: string, paint: (value: string) => string): HeroRow {
  return {
    text,
    paint: (value) => paint(value),
  };
}

/** Renders the startup hero for the sakura themes; minimal keeps the compact header. */
export function renderHeroLines(info: HeroInfo, width: number, style: Style, rows = 24): string[] {
  const inner = Math.max(1, width - 2); // account for the two-column margin
  const version = clean(info.version);
  const cwd = clean(info.cwd);
  const modelPlain = `${clean(info.model)}${info.effort ? ` · effort ${clean(info.effort)}` : ""}`;
  const tipPlain = "Tip: type /help for commands · ? opens help";
  const taglinePlain = "Explore the uncharted!";

  if (width < 58 || rows < 16) {
    const first = truncateToWidth(`KERN ${version} · ${modelPlain}`, Math.max(1, inner - 2));
    return [
      `${MARGIN}${style.brand("✦")} ${style.bold(style.accent(first))}`,
      `${MARGIN}${style.muted(truncateToWidth(cwd, inner))}`,
      `${MARGIN}${style.muted(truncateToWidth(tipPlain, inner))}`,
      `${MARGIN}${style.brand(truncateToWidth(taglinePlain, inner))}`,
      "",
    ];
  }

  const smallLabel = `${style.brand("✦")} ${style.bold(style.accent("KERN"))} ${style.muted(version)}`;
  const kRows = pixelWord("KERN");
  const hRows = pixelWord("HARNESS");
  const colors = [style.brand, style.brand, style.brand, style.accent, style.accent];
  const full = width >= 62 && rows >= 24;
  const metaBase: HeroRow[] = [
    plainRow(modelPlain, (value) => style.accent(value)),
    plainRow(cwd, (value) => style.muted(value)),
    plainRow(tipPlain, (value) => style.muted(value)),
    plainRow(taglinePlain, (value) => style.brand(value)),
  ];

  // Build row descriptors: pixel rows carry their own paint color; metadata
  // truncates plain text before styling so ANSI sequences are never cut.
  const block: Array<{ styled?: string; plain?: string; paint?: (value: string) => string; prefix?: string }> = [];
  block.push({ styled: smallLabel, prefix: "" });
  kRows.forEach((row, index) => block.push({ plain: row, paint: colors[index] ?? style.brand }));
  if (full) {
    block.push({ plain: "" });
    hRows.forEach((row, index) => block.push({ plain: row, paint: colors[index] ?? style.brand }));
  }
  for (const meta of metaBase) block.push({ plain: meta.text, paint: meta.paint });

  const whale = whaleRows();
  const whaleOffset = Math.max(0, Math.floor((block.length - whale.length) / 2));
  const out: string[] = [];
  for (let row = 0; row < block.length; row++) {
    const whaleIndex = row - whaleOffset;
    const whaleLine =
      whaleIndex >= 0 && whaleIndex < whale.length ? whaleStyled(whale[whaleIndex]!, style) : "";
    const leftWidth = whaleLine ? displayWidth(whale[whaleIndex]!) : 0;
    const rightWidth = Math.max(1, width - 2 - (leftWidth > 0 ? leftWidth + 2 : 0));
    const entry = block[row]!;
    let right: string;
    if (entry.styled !== undefined) {
      right = truncateToWidthPlain(entry.styled, rightWidth);
    } else if (entry.plain !== undefined && entry.paint) {
      right = entry.paint(truncateToWidth(entry.plain, rightWidth));
    } else {
      right = truncateToWidth(entry.plain ?? "", rightWidth);
    }
    out.push(leftWidth > 0 ? `${MARGIN}${whaleLine}  ${right}` : `${MARGIN}${right}`);
  }
  out.push("");
  return out;
}

/** Truncates an already styled fixed-width label only when it exceeds the cell budget. */
function truncateToWidthPlain(styled: string, width: number): string {
  return displayWidth(styled) <= width ? styled : truncateAnsiToWidth(styled, width);
}
