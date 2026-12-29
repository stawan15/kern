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

function atomize(text: string, maxWidth: number, initialActive = ""): { atoms: Atom[]; active: string } {
  const atoms: Atom[] = [];
  let active = initialActive;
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
  return { atoms, active };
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

/** ANSI-aware truncation: preserves SGR styling and never cuts an escape sequence. */
export function truncateAnsiToWidth(text: string, width: number): string {
  const limit = Math.max(0, Math.floor(width));
  if (limit === 0) return "";
  if (displayWidth(text) <= limit) return text;
  const ellipsis = limit >= 3 ? "..." : ".".repeat(limit);
  const available = Math.max(0, limit - displayWidth(ellipsis));
  const kept: Atom[] = [];
  if (available > 0) {
    const { atoms } = atomize(text, available);
    let used = 0;
    for (const atom of atoms) {
      if (used + atom.width > available) break;
      kept.push(atom);
      used += atom.width;
    }
  }
  for (const ch of ellipsis) kept.push({ ch, sgr: "", width: 1 });
  return atomLine(kept);
}

const isSpaceAtom = (atom: Atom): boolean => atom.ch === " ";

/** Groups atoms into word units, splitting long path-like tokens after `/`. */
function atomUnits(atoms: Atom[]): Atom[][] {
  const units: Atom[][] = [];
  let i = 0;
  while (i < atoms.length) {
    const lead: Atom[] = [];
    if (units.length === 0) {
      while (i < atoms.length && isSpaceAtom(atoms[i]!)) {
        lead.push(atoms[i]!);
        i++;
      }
    }
    const word: Atom[] = [];
    while (i < atoms.length && !isSpaceAtom(atoms[i]!)) {
      word.push(atoms[i]!);
      i++;
    }
    const trail: Atom[] = [];
    while (i < atoms.length && isSpaceAtom(atoms[i]!)) {
      trail.push(atoms[i]!);
      i++;
    }
    if (word.length === 0) {
      if (lead.length > 0 || trail.length > 0) units.push([...lead, ...trail]);
      continue;
    }
    const parts: Atom[][] = [];
    let part: Atom[] = [];
    for (const atom of word) {
      part.push(atom);
      if (atom.ch === "/") {
        parts.push(part);
        part = [];
      }
    }
    if (part.length > 0) parts.push(part);
    if (lead.length > 0 && parts[0]) parts[0] = [...lead, ...parts[0]];
    const last = parts.length - 1;
    if (trail.length > 0 && last >= 0 && parts[last]) {
      parts[last] = [...parts[last]!, ...trail];
    }
    units.push(...parts);
  }
  return units;
}

function sumWidth(atoms: Atom[]): number {
  let width = 0;
  for (const atom of atoms) width += atom.width;
  return width;
}

function splitUnit(unit: Atom[]): { lead: Atom[]; word: Atom[]; trail: Atom[] } {
  let start = 0;
  while (start < unit.length && isSpaceAtom(unit[start]!)) start++;
  let end = unit.length;
  while (end > start && isSpaceAtom(unit[end - 1]!)) end--;
  return { lead: unit.slice(0, start), word: unit.slice(start, end), trail: unit.slice(end) };
}

function layoutAtoms(atoms: Atom[], maxWidth: number): string[] {
  if (atoms.length === 0) return [""];
  const units = atomUnits(atoms);
  const lines: Atom[][] = [];
  let line: Atom[] = [];
  let lineWidth = 0;

  const pushLine = () => {
    lines.push(line);
    line = [];
    lineWidth = 0;
  };

  for (const unit of units) {
    const unitWidth = sumWidth(unit);

    if (unitWidth <= maxWidth) {
      if (lineWidth === 0) {
        line.push(...unit);
        lineWidth = unitWidth;
        continue;
      }
      if (lineWidth + unitWidth <= maxWidth) {
        line.push(...unit);
        lineWidth += unitWidth;
        continue;
      }
      const { word, trail } = splitUnit(unit);
      const wordWidth = sumWidth(word);
      if (word.length > 0 && lineWidth + wordWidth <= maxWidth) {
        line.push(...word);
        lineWidth += wordWidth;
        for (const atom of trail) {
          if (lineWidth + atom.width > maxWidth) break;
          line.push(atom);
          lineWidth += atom.width;
        }
        continue;
      }
      pushLine();
      line.push(...unit);
      lineWidth = unitWidth;
      continue;
    }

    if (lineWidth > 0) pushLine();
    const { lead, word, trail } = splitUnit(unit);
    const wordWidth = sumWidth(word);
    if (word.length > 0 && wordWidth <= maxWidth) {
      const maxLead = Math.max(0, maxWidth - wordWidth);
      let leadUsed = 0;
      for (const atom of lead) {
        if (leadUsed + atom.width > maxLead) break;
        line.push(atom);
        leadUsed += atom.width;
      }
      line.push(...word);
      lineWidth = leadUsed + wordWidth;
      for (const atom of trail) {
        if (lineWidth + atom.width > maxWidth) break;
        line.push(atom);
        lineWidth += atom.width;
      }
      continue;
    }

    let chunk: Atom[] = [];
    let chunkWidth = 0;
    for (const atom of unit) {
      if (chunkWidth > 0 && chunkWidth + atom.width > maxWidth) {
        lines.push(chunk);
        chunk = [];
        chunkWidth = 0;
        if (isSpaceAtom(atom)) continue;
      }
      if (chunkWidth === 0 && isSpaceAtom(atom) && lines.length > 0) continue;
      chunk.push(atom);
      chunkWidth += atom.width;
    }
    line = chunk;
    lineWidth = chunkWidth;
  }
  if (line.length > 0 || lines.length === 0) lines.push(line);
  return lines.map(atomLine);
}

/**
 * Wraps styled text to a terminal width, preserving SGR state across wrapped
 * lines and embedded newlines. Wrapping prefers word boundaries, keeps
 * indentation where it fits, only splits long tokens when necessary, expands
 * tabs to four spaces, and never splits grapheme clusters.
 */
export function wrapAnsiLine(line: string, width: number): string[] {
  const maxWidth = Math.max(1, Math.floor(width));
  const parts = line.replace(/\t/g, "    ").split("\n");
  const lines: string[] = [];
  let active = "";
  for (const part of parts) {
    const result = atomize(part, maxWidth, active);
    lines.push(...layoutAtoms(result.atoms, maxWidth));
    active = result.active;
  }
  return lines;
}
