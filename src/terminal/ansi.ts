const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SGR = /\x1b\[[0-9;]*m/g;

export function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (entry) => entry.segment);
}

/** Terminal cell width of styled/plain text (ANSI escapes count as zero). */
export function displayWidth(text: string): number {
  return Bun.stringWidth(text);
}

/** Truncate plain text to a terminal width, appending an ASCII ellipsis. */
export function truncateToWidth(text: string, width: number): string {
  if (width <= 0) return "";
  if (displayWidth(text) <= width) return text;
  const ellipsis = width >= 3 ? "..." : ".".repeat(width);
  const available = Math.max(0, width - displayWidth(ellipsis));
  let out = "";
  let used = 0;
  for (const part of graphemes(text)) {
    const w = displayWidth(part);
    if (used + w > available) break;
    out += part;
    used += w;
  }
  return out + ellipsis;
}

/** Keep the tail of plain text (for paths) within a terminal width. */
export function tailToWidth(text: string, width: number): string {
  if (width <= 0) return "";
  if (displayWidth(text) <= width) return text;
  const prefix = width >= 3 ? "..." : ".".repeat(width);
  const available = Math.max(0, width - displayWidth(prefix));
  const parts = graphemes(text);
  let out = "";
  let used = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i] ?? "";
    const w = displayWidth(part);
    if (used + w > available) break;
    out = part + out;
    used += w;
  }
  return prefix + out;
}

interface Atom {
  ch: string;
  sgr: string;
  width: number;
}

function atomize(text: string, maxWidth: number): Atom[] {
  const atoms: Atom[] = [];
  let active = "";
  let last = 0;

  const pushSegment = (segment: string) => {
    for (const cluster of graphemes(segment)) {
      let ch = cluster;
      let width = displayWidth(cluster);
      if (width > maxWidth) {
        ch = "?";
        width = 1;
      }
      atoms.push({ ch, sgr: active, width });
    }
  };

  SGR.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SGR.exec(text)) !== null) {
    if (match.index > last) pushSegment(text.slice(last, match.index));
    if (match[0] === "\x1b[0m") active = "";
    else active += match[0];
    last = match.index + match[0].length;
  }
  if (last < text.length) pushSegment(text.slice(last));
  return atoms;
}

function atomLine(atoms: Atom[]): string {
  if (atoms.length === 0) return "";
  let out = "";
  let current = "";
  for (const atom of atoms) {
    if (atom.sgr !== current) {
      if (current) out += "\x1b[0m";
      if (atom.sgr) out += atom.sgr;
      current = atom.sgr;
    }
    out += atom.ch;
  }
  if (current) out += "\x1b[0m";
  return out;
}

const isSpaceAtom = (atom: Atom): boolean => atom.ch === " ";

/** Groups atoms into word units with trailing spaces attached to the word. */
function atomUnits(atoms: Atom[]): Atom[][] {
  const units: Atom[][] = [];
  let i = 0;
  while (i < atoms.length) {
    const unit: Atom[] = [];
    if (units.length === 0) {
      while (i < atoms.length && isSpaceAtom(atoms[i]!)) {
        unit.push(atoms[i]!);
        i++;
      }
    }
    while (i < atoms.length && !isSpaceAtom(atoms[i]!)) {
      unit.push(atoms[i]!);
      i++;
    }
    while (i < atoms.length && isSpaceAtom(atoms[i]!)) {
      unit.push(atoms[i]!);
      i++;
    }
    if (unit.length === 0 && i < atoms.length) {
      unit.push(atoms[i]!);
      i++;
    }
    if (unit.length > 0) units.push(unit);
  }
  return units;
}

function wrapSingleLine(text: string, maxWidth: number): string[] {
  if (text === "") return [""];
  const atoms = atomize(text, maxWidth);
  const units = atomUnits(atoms);
  const lines: Atom[][] = [];
  let line: Atom[] = [];
  let lineWidth = 0;

  for (const unit of units) {
    let unitWidth = 0;
    for (const atom of unit) unitWidth += atom.width;

    if (unitWidth <= maxWidth) {
      if (lineWidth > 0 && lineWidth + unitWidth > maxWidth) {
        lines.push(line);
        line = [];
        lineWidth = 0;
      }
      line.push(...unit);
      lineWidth += unitWidth;
      continue;
    }

    if (lineWidth > 0) {
      lines.push(line);
      line = [];
      lineWidth = 0;
    }
    let chunk: Atom[] = [];
    let chunkWidth = 0;
    for (const atom of unit) {
      if (chunkWidth > 0 && chunkWidth + atom.width > maxWidth) {
        lines.push(chunk);
        chunk = [];
        chunkWidth = 0;
      }
      chunk.push(atom);
      chunkWidth += atom.width;
    }
    if (chunk.length > 0) {
      line = chunk;
      lineWidth = chunkWidth;
    }
  }
  if (line.length > 0 || lines.length === 0) lines.push(line);
  return lines.map(atomLine);
}

/**
 * Wraps styled text to a terminal width, preserving SGR state across wrapped
 * lines. Embedded newlines always start a new line, tabs expand to four
 * spaces, and visible output is the same text with no cluster splitting.
 */
export function wrapAnsiLine(line: string, width: number): string[] {
  const maxWidth = Math.max(1, Math.floor(width));
  const parts = line.replace(/\t/g, "    ").split("\n");
  const lines: string[] = [];
  for (const part of parts) lines.push(...wrapSingleLine(part, maxWidth));
  return lines;
}
