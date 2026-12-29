export interface SakuraChrome {
  headerRows: number;
  ruleTopRow: number;
  transcriptHeight: number;
}

/** Shared top/bottom chrome calculation for Sakura layouts and question panels. */
export function sakuraChrome(
  totalRows: number,
  hasUsage = false,
  inputRows = 1,
): SakuraChrome {
  const rows = Math.max(5, Math.min(Math.floor(totalRows), 5000));
  const rowsForInput = Math.max(1, Math.min(Math.floor(inputRows), 4));
  const ruleTopRow = Math.max(0, rows - (rowsForInput + 4));
  const topBarRows = hasUsage ? 2 : 1;
  const headerRows = Math.min(topBarRows, Math.max(0, ruleTopRow - 1));
  return {
    headerRows,
    ruleTopRow,
    transcriptHeight: Math.max(0, ruleTopRow - headerRows),
  };
}

/** Chooses a menu viewport window, keeping focus and any error row visible when possible. */
export function menuWindowStart(
  total: number,
  height: number,
  focus: number,
  errorLine?: number,
): number {
  const maxStart = Math.max(0, total - height);
  const clampStart = (value: number) => Math.max(0, Math.min(value, maxStart));
  if (errorLine === undefined) return clampStart(focus - Math.floor(height / 2));
  if (height <= 1) return clampStart(errorLine);
  const low = Math.max(0, Math.max(focus, errorLine) - height + 1);
  const high = Math.min(Math.min(focus, errorLine), maxStart);
  if (low <= high) {
    return clampStart(Math.max(low, Math.min(high, focus - Math.floor(height / 2))));
  }
  return clampStart(errorLine - Math.floor(height / 2));
}
