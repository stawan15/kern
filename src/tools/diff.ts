import { clipTextLength } from "../util/format.ts";

export type DiffLineKind = "context" | "add" | "del";

export interface DiffLine {
  no: number;
  text: string;
  kind: DiffLineKind;
}

export interface SideBySideRow {
  left?: DiffLine;
  right?: DiffLine;
  /** Separator shown when context between hunks was omitted. */
  gap?: boolean;
}

export interface ToolDiff {
  path: string;
  rows: SideBySideRow[];
  added: number;
  removed: number;
  truncated: boolean;
}

interface DiffOp {
  kind: "equal" | "del" | "add";
  oldNo?: number;
  newNo?: number;
  text: string;
}

const CONTEXT_LINES = 3;
const MAX_ROWS = 80;
const MAX_LINE_CHARS = 240;
const MAX_LCS_CELLS = 500_000;
const MAX_MIDDLE_LINES = 1200;

function clipLine(text: string): string {
  const clipped = clipTextLength(text, MAX_LINE_CHARS);
  return clipped.length < text.length ? `${clipped}…` : text;
}

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized) return [];
  const lines = normalized.split("\n");
  if (normalized.endsWith("\n")) lines.pop();
  return lines;
}

function middleOps(
  oldMid: readonly string[],
  newMid: readonly string[],
  prefix: number,
): { ops: DiffOp[]; added: number; removed: number; coarse: boolean } {
  const ops: DiffOp[] = [];
  const useLcs =
    oldMid.length > 0 &&
    newMid.length > 0 &&
    oldMid.length * newMid.length <= MAX_LCS_CELLS &&
    oldMid.length <= 2000 &&
    newMid.length <= 2000;
  if (useLcs) {
    const rows = oldMid.length;
    const cols = newMid.length;
    const dp: Uint32Array[] = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
    for (let i = rows - 1; i >= 0; i--) {
      const row = dp[i]!;
      const next = dp[i + 1]!;
      for (let j = cols - 1; j >= 0; j--) {
        row[j] = oldMid[i] === newMid[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    let added = 0;
    let removed = 0;
    while (i < rows && j < cols) {
      if (oldMid[i] === newMid[j]) {
        ops.push({
          kind: "equal",
          oldNo: prefix + i + 1,
          newNo: prefix + j + 1,
          text: clipLine(oldMid[i] ?? ""),
        });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        ops.push({ kind: "del", oldNo: prefix + i + 1, text: clipLine(oldMid[i] ?? "") });
        removed++;
        i++;
      } else {
        ops.push({ kind: "add", newNo: prefix + j + 1, text: clipLine(newMid[j] ?? "") });
        added++;
        j++;
      }
    }
    while (i < rows) {
      ops.push({ kind: "del", oldNo: prefix + i + 1, text: clipLine(oldMid[i] ?? "") });
      removed++;
      i++;
    }
    while (j < cols) {
      ops.push({ kind: "add", newNo: prefix + j + 1, text: clipLine(newMid[j] ?? "") });
      added++;
      j++;
    }
    return { ops, added, removed, coarse: false };
  }
  for (let index = 0; index < oldMid.length; index++) {
    ops.push({ kind: "del", oldNo: prefix + index + 1, text: clipLine(oldMid[index] ?? "") });
  }
  for (let index = 0; index < newMid.length; index++) {
    ops.push({ kind: "add", newNo: prefix + index + 1, text: clipLine(newMid[index] ?? "") });
  }
  return {
    ops,
    added: newMid.length,
    removed: oldMid.length,
    coarse: oldMid.length > 0 && newMid.length > 0,
  };
}

function rowsFromOps(ops: readonly DiffOp[]): Array<{ row: SideBySideRow; changed: boolean }> {
  const rows: Array<{ row: SideBySideRow; changed: boolean }> = [];
  for (let index = 0; index < ops.length; ) {
    const op = ops[index]!;
    if (op.kind === "equal") {
      rows.push({
        row: {
          left: { no: op.oldNo!, text: op.text, kind: "context" },
          right: { no: op.newNo!, text: op.text, kind: "context" },
        },
        changed: false,
      });
      index++;
      continue;
    }
    const dels: DiffOp[] = [];
    const adds: DiffOp[] = [];
    while (index < ops.length && ops[index]!.kind === "del") {
      dels.push(ops[index]!);
      index++;
    }
    while (index < ops.length && ops[index]!.kind === "add") {
      adds.push(ops[index]!);
      index++;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      const del = dels[k];
      const add = adds[k];
      rows.push({
        row: {
          ...(del ? { left: { no: del.oldNo!, text: del.text, kind: "del" as const } } : {}),
          ...(add ? { right: { no: add.newNo!, text: add.text, kind: "add" as const } } : {}),
        },
        changed: true,
      });
    }
  }
  return rows;
}

/** Builds compact side-by-side diff rows from before/after file contents. */
export function buildSideBySideDiff(path: string, before: string, after: string): ToolDiff {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  let prefix = 0;
  const minLength = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLength && beforeLines[prefix] === afterLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLength - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const oldMid = beforeLines.slice(prefix, beforeLines.length - suffix);
  const newMid = afterLines.slice(prefix, afterLines.length - suffix);
  if (oldMid.length === 0 && newMid.length === 0) {
    return { path, rows: [], added: 0, removed: 0, truncated: false };
  }

  const tooLarge = oldMid.length + newMid.length > MAX_MIDDLE_LINES;
  const middle = tooLarge
    ? {
        ops: [] as DiffOp[],
        added: newMid.length,
        removed: oldMid.length,
        coarse: true,
      }
    : middleOps(oldMid, newMid, prefix);

  const ops: DiffOp[] = [];
  const prefixStart = Math.max(0, prefix - CONTEXT_LINES);
  for (let index = prefixStart; index < prefix; index++) {
    ops.push({
      kind: "equal",
      oldNo: index + 1,
      newNo: index + 1,
      text: clipLine(beforeLines[index] ?? ""),
    });
  }
  ops.push(...middle.ops);
  const suffixStart = afterLines.length - suffix;
  const suffixEnd = Math.min(afterLines.length, suffixStart + CONTEXT_LINES);
  for (let index = suffixStart; index < suffixEnd; index++) {
    const beforeIndex = beforeLines.length - suffix + (index - suffixStart);
    ops.push({
      kind: "equal",
      oldNo: beforeIndex + 1,
      newNo: index + 1,
      text: clipLine(afterLines[index] ?? ""),
    });
  }

  const selected: SideBySideRow[] = [];
  if (tooLarge) {
    const beforeContextCount = Math.min(CONTEXT_LINES, prefix);
    for (let index = prefix - beforeContextCount; index < prefix; index++) {
      selected.push({
        left: { no: index + 1, text: clipLine(beforeLines[index] ?? ""), kind: "context" },
        right: { no: index + 1, text: clipLine(beforeLines[index] ?? ""), kind: "context" },
      });
    }
    const maxChanged = Math.max(1, MAX_ROWS - CONTEXT_LINES * 2 - 2);
    const changedCount = Math.min(Math.max(oldMid.length, newMid.length), maxChanged);
    for (let index = 0; index < changedCount; index++) {
      const del = index < oldMid.length ? oldMid[index] : undefined;
      const add = index < newMid.length ? newMid[index] : undefined;
      selected.push({
        ...(del !== undefined
          ? { left: { no: prefix + index + 1, text: clipLine(del), kind: "del" as const } }
          : {}),
        ...(add !== undefined
          ? { right: { no: prefix + index + 1, text: clipLine(add), kind: "add" as const } }
          : {}),
      });
    }
    if (Math.max(oldMid.length, newMid.length) > changedCount) selected.push({ gap: true });
    const afterStart = afterLines.length - suffix;
    const afterCount = Math.min(CONTEXT_LINES, suffix);
    for (let index = 0; index < afterCount; index++) {
      const beforeIndex = beforeLines.length - suffix + index;
      const afterIndex = afterStart + index;
      selected.push({
        left: { no: beforeIndex + 1, text: clipLine(beforeLines[beforeIndex] ?? ""), kind: "context" },
        right: { no: afterIndex + 1, text: clipLine(afterLines[afterIndex] ?? ""), kind: "context" },
      });
    }
  } else {
    const fullRows = rowsFromOps(ops);
    const keep = new Uint8Array(fullRows.length);
    for (let index = 0; index < fullRows.length; index++) {
      if (!fullRows[index]!.changed) continue;
      const start = Math.max(0, index - CONTEXT_LINES);
      const end = Math.min(fullRows.length - 1, index + CONTEXT_LINES);
      for (let mark = start; mark <= end; mark++) keep[mark] = 1;
    }
    let skipped = false;
    for (let index = 0; index < fullRows.length; index++) {
      if (!keep[index]) {
        if (selected.length > 0) skipped = true;
        continue;
      }
      if (skipped && selected.at(-1)?.gap !== true) selected.push({ gap: true });
      skipped = false;
      selected.push(fullRows[index]!.row);
    }
  }

  const rows: SideBySideRow[] = [];
  if (prefix > CONTEXT_LINES) rows.push({ gap: true });
  for (const row of selected) {
    if (row.gap && rows.at(-1)?.gap === true) continue;
    rows.push(row);
  }
  if (suffix > CONTEXT_LINES && rows.at(-1)?.gap !== true) rows.push({ gap: true });

  let truncated = tooLarge || middle.coarse;
  if (rows.length > MAX_ROWS) {
    rows.length = MAX_ROWS;
    rows.push({ gap: true });
    truncated = true;
  }
  return {
    path,
    rows,
    added: middle.added,
    removed: middle.removed,
    truncated,
  };
}
