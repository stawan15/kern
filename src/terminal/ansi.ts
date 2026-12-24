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

function wrapSingleLine(text: string, maxWidth: number): string[] {
  if (text === "") return [""];

  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;
  let active = "";

  const pushCluster = (cluster: string, w: number) => {
    let text = cluster;
    let width = w;
    if (width > maxWidth) {
      // No single grapheme can fit the requested cell width; keep bounds with
      // an ASCII placeholder rather than overflowing the frame.
      text = "?";
      width = 1;
    }
    if (currentWidth > 0 && currentWidth + width > maxWidth) {
      lines.push(current + (active ? "\x1b[0m" : ""));
      current = active;
      currentWidth = 0;
    }
    current += text;
    currentWidth += width;
  };

  let last = 0;
  SGR.lastIndex = 0;
  let match: RegExpExecArray | null;
  const pushPlain = (segment: string) => {
    for (const cluster of graphemes(segment)) {
      pushCluster(cluster, displayWidth(cluster));
    }
  };

  while ((match = SGR.exec(text)) !== null) {
    if (match.index > last) pushPlain(text.slice(last, match.index));
    current += match[0];
    if (match[0] === "\x1b[0m") active = "";
    else active += match[0];
    last = match.index + match[0].length;
  }
  if (last < text.length) pushPlain(text.slice(last));
  lines.push(current);
  return lines;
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
