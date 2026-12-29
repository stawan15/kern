import type { ToolDiff, SideBySideRow } from "../tools/diff.ts";
import { sanitizeTerminalText } from "../util/format.ts";
import { displayWidth, truncateToWidth } from "./ansi.ts";
import type { Style } from "./style.ts";

function cleanDiffText(text: string): string {
  return sanitizeTerminalText(text).replace(/\t/g, "    ");
}

function digitsFor(diff: ToolDiff): number {
  let max = 1;
  for (const row of diff.rows) {
    if (row.left) max = Math.max(max, String(row.left.no).length);
    if (row.right) max = Math.max(max, String(row.right.no).length);
  }
  return Math.max(2, max);
}

function cellText(
  line: SideBySideRow["left"],
  kind: "left" | "right",
  width: number,
  digits: number,
): string {
  if (!line) return " ".repeat(width);
  const sign = line.kind === "del" ? "-" : line.kind === "add" ? "+" : " ";
  const gutter = `${String(line.no).padStart(digits, " ")} ${sign} `;
  const textWidth = Math.max(0, width - displayWidth(gutter));
  const text = truncateToWidth(cleanDiffText(line.text), textWidth);
  return `${gutter}${text}${" ".repeat(Math.max(0, textWidth - displayWidth(text)))}`;
}

function styleCell(
  line: SideBySideRow["left"],
  plain: string,
  style: Style,
): string {
  if (!line) return plain;
  if (line.kind === "del") return style.diffRemoved(plain);
  if (line.kind === "add") return style.diffAdded(plain);
  return style.muted(plain);
}

/** Renders a compact side-by-side (or narrow unified) diff. Width excludes outer margin. */
export function renderSideBySideDiff(diff: ToolDiff, width: number, style: Style): string[] {
  const rows = diff.rows;
  if (rows.length === 0) return [];
  const digits = digitsFor(diff);
  if (width >= 56) {
    const separator = " │ ";
    const leftWidth = Math.floor((width - 3) / 2);
    const rightWidth = width - 3 - leftWidth;
    const lines = rows.map((row) => {
      if (row.gap) {
        return style.muted(`${"·".repeat(Math.max(1, digits + 1))} ...`);
      }
      const leftPlain = cellText(row.left, "left", leftWidth, digits);
      const rightPlain = cellText(row.right, "right", rightWidth, digits);
      return (
        styleCell(row.left, leftPlain, style) +
        style.border(separator) +
        styleCell(row.right, rightPlain, style)
      );
    });
    if (diff.truncated) lines.push(style.muted("... diff truncated"));
    return lines;
  }
  const gutterWidth = digits + 3;
  const lines: string[] = [];
  const padCell = (plain: string): string =>
    plain + " ".repeat(Math.max(0, width - displayWidth(plain)));
  for (const row of rows) {
    if (row.gap) {
      lines.push(style.muted("..."));
      continue;
    }
    if (row.left?.kind === "context" && row.right?.kind === "context") {
      const sign = " ";
      const text = truncateToWidth(cleanDiffText(row.left.text), Math.max(1, width - gutterWidth));
      const plain = `${String(row.left.no).padStart(digits, " ")} ${sign} ${text}`;
      lines.push(style.muted(truncateToWidth(plain, width)));
      continue;
    }
    if (row.left) {
      const sign = row.left.kind === "del" ? "-" : " ";
      const text = truncateToWidth(cleanDiffText(row.left.text), Math.max(1, width - gutterWidth));
      const plain = `${String(row.left.no).padStart(digits, " ")} ${sign} ${text}`;
      const cell = padCell(truncateToWidth(plain, width));
      lines.push(
        row.left.kind === "del" ? style.diffRemoved(cell) : style.muted(cell),
      );
    }
    if (row.right) {
      const sign = row.right.kind === "add" ? "+" : " ";
      const text = truncateToWidth(cleanDiffText(row.right.text), Math.max(1, width - gutterWidth));
      const plain = `${String(row.right.no).padStart(digits, " ")} ${sign} ${text}`;
      const cell = padCell(truncateToWidth(plain, width));
      lines.push(row.right.kind === "add" ? style.diffAdded(cell) : style.muted(cell));
    }
  }
  if (diff.truncated) lines.push(style.muted("... diff truncated"));
  return lines;
}
