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

function clipLine(text: string): string {
  return text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text;
}

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized) return [];
  const lines = normalized.split("\n");
  if (normalized.endsWith("\n")) lines.pop();
  return lines;
}

function buildOps(before: readonly string[], after: readonly string[]): DiffOp[] {
  let prefix = 0;
  const minLength = Math.min(before.length, after.length);
  while (prefix < minLength && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLength - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  const oldMid = before.slice(prefix, before.length - suffix);
  const newMid = after.slice(prefix, after.length - suffix);
  const ops: DiffOp[] = [];
  for (let index = 0; index < prefix; index++) {
    ops.push({ kind: "equal", oldNo: index + 1, newNo: index + 1, text: clipLine(before[index] ?? "") });
  }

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
        i++;
      } else {
        ops.push({ kind: "add", newNo: prefix + j + 1, text: clipLine(newMid[j] ?? "") });
        j++;
      }
    }
    while (i < rows) {
      ops.push({ kind: "del", oldNo: prefix + i + 1, text: clipLine(oldMid[i] ?? "") });
      i++;
    }
    while (j < cols) {
      ops.push({ kind: "add", newNo: prefix + j + 1, text: clipLine(newMid[j] ?? "") });
      j++;
    }
  } else {
    for (let index = 0; index < oldMid.length; index++) {
      ops.push({ kind: "del", oldNo: prefix + index + 1, text: clipLine(oldMid[index] ?? "") });
    }
    for (let index = 0; index < newMid.length; index++) {
      ops.push({ kind: "add", newNo: prefix + index + 1, text: clipLine(newMid[index] ?? "") });
    }
  }

  for (let index = 0; index < suffix; index++) {
    const oldIndex = before.length - suffix + index;
    const newIndex = after.length - suffix + index;
    ops.push({
      kind: "equal",
      oldNo: oldIndex + 1,
      newNo: newIndex + 1,
      text: clipLine(before[oldIndex] ?? ""),
    });
  }
  return ops;
}

/** Builds compact side-by-side diff rows from before/after file contents. */
export function buildSideBySideDiff(path: string, before: string, after: string): ToolDiff {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const ops = buildOps(beforeLines, afterLines);
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.kind === "add") added++;
    else if (op.kind === "del") removed++;
  }

  const fullRows: Array<{ row: SideBySideRow; changed: boolean }> = [];
  for (let index = 0; index < ops.length; ) {
    const op = ops[index]!;
    if (op.kind === "equal") {
      fullRows.push({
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
      fullRows.push({
        row: {
          ...(del ? { left: { no: del.oldNo!, text: del.text, kind: "del" as const } } : {}),
          ...(add ? { right: { no: add.newNo!, text: add.text, kind: "add" as const } } : {}),
        },
        changed: true,
      });
    }
  }

  const keep = new Uint8Array(fullRows.length);
  for (let index = 0; index < fullRows.length; index++) {
    if (!fullRows[index]!.changed) continue;
    const start = Math.max(0, index - CONTEXT_LINES);
    const end = Math.min(fullRows.length - 1, index + CONTEXT_LINES);
    for (let mark = start; mark <= end; mark++) keep[mark] = 1;
  }

  const rows: SideBySideRow[] = [];
  let omitted = false;
  for (let index = 0; index < fullRows.length; index++) {
    if (keep[index]) {
      if (omitted && rows.length > 0) rows.push({ gap: true });
      omitted = false;
      rows.push(fullRows[index]!.row);
    } else {
      omitted = true;
    }
  }
  let truncated = false;
  if (rows.length > MAX_ROWS) {
    rows.length = MAX_ROWS;
    rows.push({ gap: true });
    truncated = true;
  }
  return { path, rows, added, removed, truncated };
}
