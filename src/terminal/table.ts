import { displayWidth, truncateToWidth, wrapAnsiLine } from "./ansi.ts";
import type { Style } from "./style.ts";
import { isFenceLine, renderInline } from "./transcript.ts";

export type TableAlign = "left" | "center" | "right";

export interface MarkdownTable {
  header: string[];
  align: TableAlign[];
  rows: string[][];
}

export interface ParsedTableAt {
  table: MarkdownTable;
  /** Index of the first line after the table block. */
  next: number;
}

function hasClosingBackticks(text: string, from: number, run: number): boolean {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let count = 1;
      while (text[i + count] === "`") count++;
      if (count === run) return true;
      i += count;
    } else {
      i++;
    }
  }
  return false;
}

function trailingBackslashes(text: string, beforeIndex: number): number {
  let count = 0;
  for (let i = beforeIndex; i >= 0 && text[i] === "\\"; i--) count++;
  return count;
}

function splitRow(line: string): string[] | null {
  let text = line.trim();
  if (!text.includes("|")) return null;
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|")) {
    const backslashes = trailingBackslashes(text, text.length - 2);
    if (backslashes % 2 === 0) text = text.slice(0, -1);
  }

  const cells: string[] = [];
  let current = "";
  let codeTicks = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "\\" && text[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "\\" && codeTicks === 0) {
      const next = text[i + 1] ?? "";
      if (next === "\\") {
        current += "\\\\";
        i++;
        continue;
      }
      if (next === "`") {
        current += "\\`";
        i++;
        continue;
      }
    }
    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      if (codeTicks === 0) {
        if (hasClosingBackticks(text, i + run, run)) codeTicks = run;
      } else if (run === codeTicks) {
        codeTicks = 0;
      }
      current += "`".repeat(run);
      i += run - 1;
      continue;
    }
    if (ch === "|" && codeTicks === 0) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function hasUnescapedPipe(text: string): boolean {
  let codeTicks = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "\\" && text[i + 1] === "|") {
      i++;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      if (codeTicks === 0) {
        if (hasClosingBackticks(text, i + run, run)) codeTicks = run;
      } else if (run === codeTicks) {
        codeTicks = 0;
      }
      i += run - 1;
      continue;
    }
    if (ch === "|" && codeTicks === 0) return true;
  }
  return false;
}

function isDelimiterCell(cell: string): boolean {
  return /^:?-{1,}:?$/.test(cell.trim());
}

/** Detects a GFM pipe table starting at `start` in already-sanitized lines. */
export function parseMarkdownTable(lines: string[], start: number): ParsedTableAt | null {
  const headerLine = lines[start];
  if (headerLine === undefined || /^\s/.test(headerLine)) return null;
  const trimmedHeader = headerLine.trim();
  if (/^(?:#{1,6}\s|>|[-*+]\s|\d+\.\s)/.test(trimmedHeader) || isFenceLine(headerLine)) return null;
  const header = splitRow(headerLine);
  if (!header || header.length === 0) return null;
  const delimiter = splitRow(lines[start + 1] ?? "");
  if (!delimiter || delimiter.length !== header.length || !delimiter.every(isDelimiterCell)) return null;

  const align: TableAlign[] = delimiter.map((cell) => {
    const value = cell.trim();
    if (value.startsWith(":") && value.endsWith(":")) return "center";
    if (value.endsWith(":")) return "right";
    return "left";
  });
  const rows: string[][] = [];
  let i = start + 2;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || isFenceLine(line)) break;
    if (/^(?:#{1,6}\s|>|[-*+]\s|\d+\.\s)/.test(trimmed)) break;
    if (!hasUnescapedPipe(trimmed)) break;
    const cells = splitRow(line);
    if (!cells) break;
    // GFM tables allow omitted outer pipes on body rows; pipe-containing prose
    // directly after the rows is consumed as a row until a blank line.
    rows.push(header.map((_, index) => cells[index] ?? ""));
    i++;
  }
  return { table: { header, align, rows }, next: i };
}

function alignCell(content: string, width: number, align: TableAlign): string {
  const current = displayWidth(content);
  if (current >= width) return content;
  const padding = width - current;
  if (align === "right") return " ".repeat(padding) + content;
  if (align === "center") {
    const left = Math.floor(padding / 2);
    return " ".repeat(left) + content + " ".repeat(padding - left);
  }
  return content + " ".repeat(padding);
}

function sumWidths(widths: number[]): number {
  let total = 0;
  for (const width of widths) total += width;
  return total;
}

function plainInline(text: string, style: Style): string {
  return renderInline(text, style).replace(/\x1b\[[0-9;]*m/g, "");
}

function renderCards(table: MarkdownTable, style: Style, maxWidth: number): string[] {
  const lines: string[] = [];
  if (maxWidth < 4) {
    if (table.rows.length === 0) {
      for (const header of table.header) {
        lines.push(...wrapAnsiLine(renderInline(header, style), maxWidth));
      }
      return lines;
    }
    table.rows.forEach((row, rowIndex) => {
      if (rowIndex > 0) lines.push("");
      table.header.forEach((_, columnIndex) => {
        lines.push(...wrapAnsiLine(renderInline(row[columnIndex] ?? "", style), maxWidth));
      });
    });
    return lines;
  }
  if (table.rows.length === 0) {
    for (const header of table.header) {
      const wrapped = wrapAnsiLine(style.bold(renderInline(header, style)), maxWidth);
      lines.push(...wrapped);
    }
    return lines;
  }
  table.rows.forEach((row, rowIndex) => {
    if (rowIndex > 0) lines.push("");
    table.header.forEach((header, columnIndex) => {
      const labelRaw = plainInline(header, style).trim() || `Column ${columnIndex + 1}`;
      const label = truncateToWidth(labelRaw, Math.max(0, maxWidth - 3));
      const prefixWidth = displayWidth(label) + 2;
      const available = Math.max(1, maxWidth - prefixWidth);
      const labelStyled = style.bold(style.brand(label));
      const wrapped = wrapAnsiLine(renderInline(row[columnIndex] ?? "", style), available);
      if (wrapped.length === 0) {
        lines.push(`${labelStyled}:`);
        return;
      }
      lines.push(`${labelStyled}: ${wrapped[0]}`);
      for (let i = 1; i < wrapped.length; i++) {
        lines.push(" ".repeat(prefixWidth) + wrapped[i]);
      }
    });
  });
  return lines;
}

function renderBoxTable(table: MarkdownTable, style: Style, maxWidth: number): string[] {
  const columns = table.header.length;
  const overhead = 3 * columns + 1;
  const available = maxWidth - overhead;
  if (columns === 0 || available <= 0) return renderCards(table, style, maxWidth);

  const normalizedRows = table.rows.map((row) => table.header.map((_, index) => row[index] ?? ""));
  const headerStyled = table.header.map((cell) => style.bold(renderInline(cell, style)));
  const rowsStyled = normalizedRows.map((row) => row.map((cell) => renderInline(cell, style)));
  const natural = table.header.map((_, index) => {
    let width = Math.max(1, displayWidth(headerStyled[index] ?? ""));
    for (const row of rowsStyled) {
      width = Math.max(width, displayWidth(row[index] ?? ""));
    }
    return width;
  });
  const minWidths = natural.map((width, index) =>
    Math.min(width, Math.max(10, Math.min(displayWidth(table.header[index] ?? ""), 16))),
  );
  const minimumTotal = sumWidths(minWidths);
  if (available < Math.max(columns * 14, minimumTotal)) return renderCards(table, style, maxWidth);

  let widths: number[];
  if (sumWidths(natural) <= available) {
    widths = natural.slice();
  } else {
    const needs = natural.map((width, index) => Math.max(0, width - (minWidths[index] ?? 0)));
    const totalNeed = sumWidths(needs);
    const remaining = available - minimumTotal;
    widths = minWidths.slice();
    if (remaining > 0 && totalNeed > 0) {
      const shares = needs.map((need) => (remaining * need) / totalNeed);
      const floors = shares.map((share) => Math.floor(share));
      widths = minWidths.map((width, index) => width + (floors[index] ?? 0));
      let leftover = remaining - sumWidths(floors);
      const order = shares
        .map((share, index) => ({
          index,
          fraction: share - Math.floor(share),
          need: needs[index] ?? 0,
        }))
        .sort((a, b) => b.fraction - a.fraction || b.need - a.need);
      let cursor = 0;
      while (leftover > 0 && order.length > 0) {
        const target = order[cursor % order.length]?.index;
        if (target === undefined) break;
        if ((widths[target] ?? 0) < (natural[target] ?? 0)) {
          widths[target] = (widths[target] ?? 0) + 1;
          leftover--;
        }
        cursor++;
        if (cursor > order.length * 4) break;
      }
    }
  }

  const border = (left: string, middle: string, right: string) =>
    style.border(`${left}${widths.map((width) => "─".repeat(width + 2)).join(middle)}${right}`);
  const vertical = style.border("│");
  const lines: string[] = [border("┌", "┬", "┐")];

  const renderRow = (cells: string[], align: TableAlign[]) => {
    const wrapped = cells.map((cell, index) => wrapAnsiLine(cell, widths[index] ?? 1));
    const height = Math.max(1, ...wrapped.map((entry) => entry.length));
    for (let lineIndex = 0; lineIndex < height; lineIndex++) {
      const content = wrapped.map((entry, index) => {
        const line = entry[lineIndex] ?? "";
        return ` ${alignCell(line, widths[index] ?? 1, align[index] ?? "left")} `;
      });
      lines.push(vertical + content.join(vertical) + vertical);
    }
  };

  renderRow(headerStyled, table.align);
  if (table.rows.length > 0) {
    lines.push(border("├", "┼", "┤"));
    for (const row of rowsStyled) renderRow(row, table.align);
  }
  lines.push(border("└", "┴", "┘"));
  return lines;
}

/**
 * Renders a parsed Markdown table for the terminal within maxWidth cells.
 * Uses box-drawing borders when columns fit and falls back to stacked
 * label/value cards for very narrow or very wide-column-count tables.
 */
export function renderMarkdownTable(table: MarkdownTable, style: Style, maxWidth: number): string[] {
  const width = Math.max(1, Math.floor(maxWidth));
  return renderBoxTable(table, style, width);
}
