import { formatDuration, sanitizeTerminalText } from "../util/format.ts";
import { displayWidth, graphemes, truncateAnsiToWidth, truncateToWidth, wrapAnsiLine } from "./ansi.ts";
import { renderSideBySideDiff } from "./diff-view.ts";
import { renderHeroLines } from "./hero.ts";
import { themeLabel } from "./style.ts";
import { parseMarkdownTable, renderMarkdownTable } from "./table.ts";
import {
  createLineState,
  formatError,
  formatMarkdownLine,
  formatReceipt,
  isFenceLine,
  renderInline,
} from "./transcript.ts";
import type { ToolDisplay } from "./transcript.ts";
import { TUI_COMMANDS } from "./commands.ts";
import { menuWindowStart, sakuraChrome } from "./layout.ts";
import type { TuiFrame, TuiFrameOptions, TuiItem, TuiRenderCache } from "./tui.ts";

const MARGIN = 2;
const SPINNER = ["-", "\\", "|", "/"];
const INPUT_PLACEHOLDER = "Type a task, or / for commands...";
const EMPTY_HINT = "Try: explain this repo · fix failing tests · review my changes";

function clean(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/g, " ").trim();
}

function compactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.max(0, Math.round(n)));
}

function pushWrapped(
  out: string[],
  text: string,
  width: number,
  prefix: string,
  continuation: string,
): void {
  const parts = wrapAnsiLine(text, Math.max(1, width));
  parts.forEach((line, index) => {
    out.push((index === 0 ? prefix : continuation) + line);
  });
}

function renderNoticeSakura(
  notice: Extract<TuiItem, { kind: "notice" }>,
  cols: number,
  style: TuiFrameOptions["style"],
): string[] {
  const margin = " ".repeat(MARGIN);
  const contentWidth = Math.max(1, cols - MARGIN * 2);
  const out: string[] = [];
  const tone = notice.tone ?? "brand";
  const title = sanitizeTerminalText(notice.title);
  const titleStyled =
    tone === "warn"
      ? style.bold(style.warn(title))
      : tone === "err"
        ? style.bold(style.err(title))
        : style.bold(style.brand(title));
  pushWrapped(out, titleStyled, contentWidth, `${margin}${style.brand("●")} `, `${margin}  `);
  for (const line of notice.lines) {
    pushWrapped(out, sanitizeTerminalText(line), contentWidth - 2, `${margin}  `, `${margin}  `);
  }
  if (notice.footer) {
    pushWrapped(
      out,
      style.muted(sanitizeTerminalText(notice.footer)),
      contentWidth - 2,
      `${margin}  `,
      `${margin}  `,
    );
  }
  return out;
}

function renderAssistantSakura(
  text: string,
  cols: number,
  style: TuiFrameOptions["style"],
  initialInCode = false,
): string[] {
  const margin = " ".repeat(MARGIN);
  const maxWidth = Math.max(1, cols - MARGIN * 2);
  const contentWidth = Math.max(1, maxWidth - 2);
  const out: string[] = [];
  const state = createLineState();
  state.inCode = initialInCode;
  const rawLines = text.split("\n");
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const cleaned = rawLines.map((raw) => sanitizeTerminalText(raw).replace(/\t/g, "    "));
  let bulletPending = true;
  const push = (rendered: string) => {
    if (rendered === "") {
      out.push("");
      return;
    }
    if (bulletPending) {
      out.push(`${margin}${style.brand("●")} ${rendered}`);
      bulletPending = false;
    } else {
      out.push(`${margin}  ${rendered}`);
    }
  };

  for (let index = 0; index < cleaned.length; index++) {
    const cleanRaw = cleaned[index] ?? "";
    if (!state.inCode && !isFenceLine(cleanRaw)) {
      const parsed = parseMarkdownTable(cleaned, index);
      if (parsed) {
        state.lastBlank = false;
        for (const line of renderMarkdownTable(parsed.table, style, contentWidth)) push(line);
        index = parsed.next - 1;
        continue;
      }
    }
    const list =
      state.inCode || isFenceLine(cleanRaw)
        ? null
        : cleanRaw.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
    if (list) {
      state.lastBlank = false;
      const rawIndent = list[1] ?? "";
      const marker = list[2] ?? "-";
      const markerWidth = displayWidth(marker) + 1;
      if (markerWidth < contentWidth) {
        const availableTarget = Math.min(12, Math.max(1, contentWidth - markerWidth));
        const maxIndent = Math.max(0, contentWidth - markerWidth - availableTarget);
        const indent = displayWidth(rawIndent) <= maxIndent ? rawIndent : " ".repeat(maxIndent);
        const prefixStyled = `${indent}${style.dim(marker)} `;
        const prefixWidth = displayWidth(indent) + markerWidth;
        const available = Math.max(1, contentWidth - prefixWidth);
        const wrapped = wrapAnsiLine(renderInline(list[3] ?? "", style), available);
        wrapped.forEach((line, wrappedIndex) => {
          push((wrappedIndex === 0 ? prefixStyled : " ".repeat(prefixWidth)) + line);
        });
        continue;
      }
    }
    const rendered = formatMarkdownLine(cleanRaw, style, state);
    if (rendered === null) continue;
    if (rendered === "") {
      out.push("");
      continue;
    }
    for (const line of wrapAnsiLine(rendered, contentWidth)) push(line);
  }
  if (bulletPending) out.push(`${margin}${style.brand("●")}`);
  return out;
}

function toolHeader(
  display: ToolDisplay,
  diffAdded: number | undefined,
  diffRemoved: number | undefined,
  style: TuiFrameOptions["style"],
): string {
  const target = sanitizeTerminalText(display.target);
  const duration = style.muted(formatDuration(display.durationMs));
  const name = sanitizeTerminalText(display.name).replace(/\s+/g, " ").trim() || "tool";
  const detailText = display.detail ? sanitizeTerminalText(display.detail).replace(/\s+/g, " ").trim() : "";
  const status = display.ok ? "" : ` ${style.err("failed")}`;
  if (name === "edit" || name === "write") {
    const stats =
      diffAdded !== undefined || diffRemoved !== undefined
        ? `(+${diffAdded ?? 0} -${diffRemoved ?? 0})`
        : detailText;
    const extra = stats ? ` ${style.muted(stats)}` : "";
    return `${style.brand("●")} ${style.bold(style.accent(target))} ${style.muted("·")} ${duration}${extra}${status}`;
  }
  const label =
    name === "bash"
      ? `Bash(${target})`
      : name === "question"
        ? `Question(${target})`
        : `${name}(${target})`;
  const detail = detailText ? ` ${style.muted(`· ${detailText}`)}` : "";
  return `${style.brand("●")} ${style.bold(style.accent(label))} ${style.muted("·")} ${duration}${detail}${status}`;
}

function renderToolSakura(
  item: Extract<TuiItem, { kind: "tool" }>,
  cols: number,
  style: TuiFrameOptions["style"],
): string[] {
  const margin = " ".repeat(MARGIN);
  const contentWidth = Math.max(1, cols - MARGIN * 2);
  const out: string[] = [];
  const diff = item.diff;
  const header = toolHeader(
    item.display,
    diff?.added,
    diff?.removed,
    style,
  );
  out.push(`${margin}${truncateAnsiToWidth(header, contentWidth)}`);
  if (diff && diff.rows.length > 0 && item.display.ok) {
    const diffWidth = Math.max(1, contentWidth - 2);
    for (const line of renderSideBySideDiff(diff, diffWidth, style)) {
      out.push(`${margin}  ${line}`);
    }
  }
  return out;
}

function renderItemSakura(
  item: TuiItem,
  cols: number,
  style: TuiFrameOptions["style"],
  initialInCode = false,
): string[] {
  const margin = " ".repeat(MARGIN);
  const contentWidth = Math.max(1, cols - MARGIN * 2);
  switch (item.kind) {
    case "user": {
      const out: string[] = [];
      const wordsWidth = Math.max(1, contentWidth - 2);
      for (const raw of sanitizeTerminalText(item.text).split("\n")) {
        const wrapped = wrapAnsiLine(style.bold(raw), wordsWidth);
        wrapped.forEach((line, index) => {
          out.push(
            `${margin}${index === 0 ? style.bold(style.brand(">")) : " "} ${line}`,
          );
        });
      }
      return out;
    }
    case "assistant":
      return renderAssistantSakura(item.text, cols, style, initialInCode);
    case "tool":
      return renderToolSakura(item, cols, style);
    case "receipt": {
      const receiptLines = wrapAnsiLine(formatReceipt(item.receipt, style), contentWidth);
      return receiptLines.map((line) => `${margin}  ${line}`);
    }
    case "error": {
      const out: string[] = [];
      pushWrapped(out, formatError(item.message, style), contentWidth, `${margin}`, `${margin}  `);
      return out;
    }
    case "notice":
      return renderNoticeSakura(item, cols, style);
  }
}

function buildTranscript(
  opts: TuiFrameOptions,
  cols: number,
  style: TuiFrameOptions["style"],
  rows: number,
  cache?: TuiRenderCache,
): string[] {
  const lines: string[] = [];
  const hero = renderHeroLines(opts.info, cols, style, rows);
  lines.push(...hero);
  if (opts.items.length === 0) {
    const width = Math.max(1, cols - MARGIN * 2);
    for (const line of wrapAnsiLine(style.muted(EMPTY_HINT), width)) {
      lines.push(`${" ".repeat(MARGIN)}${line}`);
    }
  } else {
    let prevKind: string | undefined;
    let openFence = false;
    for (const item of opts.items) {
      if (item.kind === "user") openFence = false;
      if (lines.length > 0) {
        const grouped = (item.kind === "tool" || item.kind === "receipt") && (prevKind === "tool" || prevKind === "receipt");
        if (!grouped && lines[lines.length - 1] !== "") lines.push("");
      }
      const key = `${cols}|${style.theme}|${item.kind}|${item.kind === "assistant" ? item.text.length : 0}|${openFence ? 1 : 0}`;
      const cached = cache?.itemLines.get(item);
      let rendered: string[];
      if (cached && cached.key === key) {
        rendered = cached.lines;
      } else {
        rendered = renderItemSakura(item, cols, style, openFence);
        cache?.itemLines.set(item, { key, lines: rendered });
      }
      if (rendered.length > 0) {
        lines.push(...rendered);
        prevKind = item.kind;
      }
      if (item.kind === "assistant") {
        for (const raw of item.text.split("\n")) {
          const line = sanitizeTerminalText(raw).replace(/\t/g, "    ");
          if (isFenceLine(line)) openFence = !openFence;
        }
      }
    }
  }
  if (opts.busy && !opts.menu && !opts.question) {
    if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
    const maxContent = Math.max(1, cols - MARGIN * 2);
    const elapsed =
      opts.busyElapsedMs !== undefined && Number.isFinite(opts.busyElapsedMs) && opts.busyElapsedMs > 0
        ? ` · ${formatDuration(opts.busyElapsedMs)}`
        : "";
    const active = opts.activeTool
      ? ` · ${clean(opts.activeTool.name)} ${clean(opts.activeTool.target)}`
      : "";
    const rest = truncateToWidth(`Thinking${elapsed}${active} · ctrl+c interrupt`, Math.max(1, maxContent - 2));
    lines.push(`${" ".repeat(MARGIN)}${style.info("✦")} ${style.accent(rest)}`);
  }
  return lines;
}

function renderTopBar(opts: TuiFrameOptions, cols: number, style: TuiFrameOptions["style"]): string[] {
  const margin = " ".repeat(MARGIN);
  const available = Math.max(1, cols - MARGIN * 2);
  const left = `${style.bold(style.accent(">_"))} ${style.bold(style.brand("kern"))} ${style.muted(clean(opts.info.version))}`;
  const right = `${style.brand("●")} ${style.muted(themeLabel(style.theme))}`;
  const leftWidth = displayWidth(left);
  const rightWidth = displayWidth(right);
  const row0 =
    leftWidth + 1 + rightWidth <= available
      ? `${margin}${left}${" ".repeat(available - leftWidth - rightWidth)}${right}${margin}`
      : `${margin}${truncateToWidth(clean(`>_ kern ${opts.info.version}`), available)}`;
  const out = [row0];
  if (opts.info.usage) {
    out.push(`${margin}${style.muted(truncateToWidth(clean(opts.info.usage), available))}`);
  }
  return out;
}

function fitInputWindow(
  chars: string[],
  cursor: number,
  width: number,
): { text: string; cursorWidth: number } {
  const maxWidth = Math.max(1, width);
  const widths = chars.map((char) => displayWidth(char));
  let start = cursor;
  let cursorWidth = 0;
  while (start > 0) {
    const w = widths[start - 1] ?? 0;
    if (cursorWidth + w > maxWidth) break;
    start--;
    cursorWidth += w;
  }
  let end = start;
  let used = 0;
  while (end < chars.length) {
    const w = widths[end] ?? 0;
    if (used + w > maxWidth) break;
    used += w;
    end++;
  }
  return { text: chars.slice(start, end).join(""), cursorWidth };
}

function splitInputLines(chars: string[]): string[][] {
  const lines: string[][] = [[]];
  for (const char of chars) {
    if (char === "\n") lines.push([]);
    else lines[lines.length - 1]?.push(char);
  }
  return lines;
}

function parseContextPercent(label: string | undefined): number | undefined {
  const match = label?.match(/(\d+)\s*%/);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : undefined;
}

export function renderSakuraFrame(opts: TuiFrameOptions, cache?: TuiRenderCache): TuiFrame {
  const cols = Math.max(10, Math.min(Math.floor(opts.width), 10000));
  const rows = Math.max(5, Math.min(Math.floor(opts.height), 5000));
  const style = opts.style;
  const margin = " ".repeat(MARGIN);
  const lines = new Array<string>(rows).fill("");
  const questionActive = opts.question !== undefined;
  const questionInput = opts.question?.input;
  const inputChars = questionInput
    ? graphemes(questionInput.text)
    : questionActive
      ? []
      : opts.busy || opts.menu || !opts.inputText
        ? []
        : graphemes(opts.inputText);
  const inputLines = splitInputLines(
    questionInput ? inputChars : opts.inputText ? inputChars : [],
  );
  const desiredInputRows = questionInput
    ? 1
    : questionActive || opts.busy || opts.menu || !opts.inputText
      ? 1
      : inputLines.length;
  const maxInputRows = Math.max(1, Math.min(4, rows - 4));
  const inputRows = Math.max(1, Math.min(desiredInputRows, maxInputRows));
  const chrome = sakuraChrome(rows, Boolean(opts.info.usage), inputRows);
  const { ruleTopRow, headerRows, transcriptHeight } = chrome;

  const topBar = renderTopBar(opts, cols, style);
  for (let i = 0; i < headerRows; i++) lines[i] = topBar[i] ?? "";

  const paletteInput = opts.inputText;
  const commandPaletteMatches =
    !questionActive &&
    !opts.menu &&
    !opts.busy &&
    paletteInput.startsWith("/") &&
    !/\s/.test(paletteInput)
      ? TUI_COMMANDS.filter((command) => command.name.startsWith(paletteInput))
      : [];

  let offset = 0;
  let slice: string[];
  if (opts.question) {
    // QuestionPromptModel already windows its own panel to the shared viewport height.
    slice = opts.question.lines.slice(0, transcriptHeight);
  } else if (opts.menu) {
    const menuLines = opts.menu.lines;
    const focus = Math.min(Math.max(0, opts.menu.focus ?? 0), Math.max(0, menuLines.length - 1));
    let start = 0;
    if (transcriptHeight > 0 && menuLines.length > transcriptHeight) {
      const errorLine =
        opts.menu.errorLine !== undefined
          ? Math.min(Math.max(0, opts.menu.errorLine), menuLines.length - 1)
          : undefined;
      start = menuWindowStart(menuLines.length, transcriptHeight, focus, errorLine);
    }
    slice = menuLines.slice(start, start + transcriptHeight);
  } else {
    const allLines = buildTranscript(opts, cols, style, rows, cache);
    if (opts.items.length === 0 && opts.scrollOffset === 0) {
      slice = allLines.slice(0, transcriptHeight);
    } else {
      const maxOffset = Math.max(0, allLines.length - transcriptHeight);
      offset = Math.min(Math.max(0, opts.scrollOffset), maxOffset);
      const start = Math.max(0, allLines.length - transcriptHeight - offset);
      slice = allLines.slice(start, start + transcriptHeight);
    }
  }
  for (let i = 0; i < transcriptHeight; i++) {
    lines[headerRows + i] = slice[i] ?? "";
  }

  if (commandPaletteMatches.length > 0 && transcriptHeight > 0) {
    const maxRows = Math.min(commandPaletteMatches.length, transcriptHeight, 4);
    const showSummary = commandPaletteMatches.length > maxRows && maxRows > 1;
    const listed = showSummary ? maxRows - 1 : maxRows;
    const startRow = ruleTopRow - maxRows;
    const paletteWidth = Math.max(1, cols - MARGIN * 2 - 4);
    const nameColumn = Math.min(18, paletteWidth);
    const descWidth = Math.max(0, paletteWidth - nameColumn - 1);
    for (let i = 0; i < listed; i++) {
      const command = commandPaletteMatches[i]!;
      const name = truncateToWidth(command.name, nameColumn).padEnd(nameColumn, " ");
      const desc = descWidth > 0 ? truncateToWidth(command.description, descWidth) : "";
      lines[startRow + i] = `${margin}  ${style.bold(style.brand(name))}${desc ? ` ${style.muted(desc)}` : ""}`;
    }
    if (showSummary) {
      const hidden = commandPaletteMatches.length - listed;
      lines[startRow + listed] = `${margin}  ${style.muted(truncateToWidth(`+${hidden} more command${hidden === 1 ? "" : "s"}`, paletteWidth))}`;
    }
  }

  // Rounded input box + progress bar + footer.
  const borderInner = Math.max(0, cols - 6);
  const contentWidth = Math.max(1, cols - 9);
  const border = (s: string) => style.border(s);
  lines[ruleTopRow] = `${margin}${border("╭")}${border("─".repeat(borderInner))}${border("╮")}  `;
  lines[ruleTopRow + inputRows + 1] = `${margin}${border("╰")}${border("─".repeat(borderInner))}${border("╯")}  `;
  const inputPrefix = `${margin}${border("│")} ${style.bold(style.brand(">"))} `;
  let cursorRow = ruleTopRow + 1;
  let cursorCol = MARGIN + 4;
  let cursorVisible = false;
  const boxInputLine = (content: string, padWidth = contentWidth): string =>
    `${inputPrefix}${content}${" ".repeat(Math.max(0, padWidth - displayWidth(content)))}${border("│")}  `;
  if (questionActive) {
    if (questionInput) {
      const chars = inputChars;
      const cursor = Math.min(Math.max(0, questionInput.cursor), chars.length);
      const window = fitInputWindow(chars, cursor, contentWidth);
      lines[ruleTopRow + 1] = boxInputLine(window.text);
      cursorRow = ruleTopRow + 1;
      cursorCol = MARGIN + 4 + window.cursorWidth;
      cursorVisible = true;
    } else {
      lines[ruleTopRow + 1] = boxInputLine(style.muted(truncateToWidth("answer question", contentWidth)));
    }
  } else if (opts.updating) {
    const progress = truncateToWidth(
      `updating: ${clean(opts.updateProgress ?? "checking for updates...")}`,
      contentWidth,
    );
    lines[ruleTopRow + 1] = boxInputLine(style.muted(progress));
  } else if (opts.busy) {
    const frame = SPINNER[opts.spinner % SPINNER.length] ?? "-";
    let working: string;
    if (opts.activeTool && contentWidth >= 3) {
      const available = contentWidth - 2; // spinner + space
      const nameFull = clean(opts.activeTool.name) || "tool";
      const nameBudget = Math.max(1, Math.min(available - 1, displayWidth(nameFull)));
      const nameText = truncateToWidth(nameFull, nameBudget);
      const remaining = Math.max(0, available - displayWidth(nameText) - 1);
      const targetText =
        remaining > 0 ? truncateToWidth(clean(opts.activeTool.target), remaining) : "";
      working = `${style.accent(frame)} ${style.bold(nameText)}${targetText ? ` ${style.muted(targetText)}` : ""}`;
    } else if (contentWidth >= 3) {
      working = `${style.accent(frame)} ${style.muted(truncateToWidth("thinking...", contentWidth - 2))}`;
    } else {
      working = style.accent(truncateToWidth(frame, contentWidth));
    }
    lines[ruleTopRow + 1] = boxInputLine(working);
  } else if (opts.menu) {
    lines[ruleTopRow + 1] = boxInputLine(style.muted(truncateToWidth(clean(opts.menu.label ?? "provider menu"), contentWidth)));
  } else if (opts.inputText.length === 0) {
    lines[ruleTopRow + 1] = boxInputLine(style.muted(truncateToWidth(INPUT_PLACEHOLDER, contentWidth)));
    cursorRow = ruleTopRow + 1;
    cursorCol = MARGIN + 4;
    cursorVisible = true;
  } else {
    const chars = inputChars;
    const linesForInput = splitInputLines(chars);
    const cursor = Math.min(Math.max(0, opts.inputCursor), chars.length);
    let cursorLine = 0;
    let cursorOffset = 0;
    for (let index = 0; index < cursor; index++) {
      if (chars[index] === "\n") {
        cursorLine++;
        cursorOffset = 0;
      } else {
        cursorOffset++;
      }
    }
    let startLine = Math.max(0, cursorLine - inputRows + 1);
    if (startLine + inputRows > linesForInput.length) startLine = Math.max(0, linesForInput.length - inputRows);
    for (let rowIndex = 0; rowIndex < inputRows; rowIndex++) {
      const logical = startLine + rowIndex;
      const lineChars = linesForInput[logical] ?? [];
      if (logical === cursorLine) {
        const window = fitInputWindow(lineChars, Math.min(cursorOffset, lineChars.length), contentWidth);
        lines[ruleTopRow + 1 + rowIndex] = boxInputLine(window.text);
        cursorRow = ruleTopRow + 1 + rowIndex;
        cursorCol = MARGIN + 4 + window.cursorWidth;
        cursorVisible = true;
      } else {
        lines[ruleTopRow + 1 + rowIndex] = boxInputLine(fitInputWindow(lineChars, 0, contentWidth).text);
      }
    }
  }

  // Progress bar row.
  const progressRow = ruleTopRow + inputRows + 2;
  const footerRow = ruleTopRow + inputRows + 3;
  const used = opts.info.contextUsed;
  const limit = opts.info.contextLimit;
  const percent =
    used !== undefined && limit !== undefined && Number.isFinite(used) && Number.isFinite(limit) && limit > 0
      ? Math.max(0, Math.min(100, (used / limit) * 100))
      : parseContextPercent(opts.info.context);
  let progressRight = "";
  if (used !== undefined && limit !== undefined && limit > 0) {
    progressRight = `${compactTokens(used)}/${compactTokens(limit)} ${percent?.toFixed(1) ?? "0.0"}%`;
  } else if (opts.info.context) {
    progressRight = `${clean(opts.info.context)}${opts.info.contextLimit ? "" : " · estimated"}`;
  }
  const progressAvailable = Math.max(0, cols - MARGIN * 2);
  progressRight = truncateToWidth(progressRight, progressAvailable);
  const progressRightWidth = displayWidth(progressRight);
  let progressLine = "";
  if (
    percent !== undefined &&
    progressAvailable >= 12 &&
    progressRightWidth < progressAvailable
  ) {
    const gap = progressRight ? 2 : 0;
    const barWidth = Math.max(0, progressAvailable - progressRightWidth - gap);
    const filled = Math.round((barWidth * percent) / 100);
    const bar =
      barWidth > 0
        ? `${style.brand("█".repeat(filled))}${style.border("░".repeat(Math.max(0, barWidth - filled)))}`
        : "";
    const tone = opts.info.contextTone;
    const rightStyled = !progressRight
      ? ""
      : tone === "err"
        ? style.err(progressRight)
        : tone === "warn"
          ? style.warn(progressRight)
          : style.muted(progressRight);
    progressLine = `${margin}${bar}${" ".repeat(gap)}${rightStyled}`;
  } else if (progressRight) {
    progressLine = `${margin}${style.muted(progressRight)}`;
  }
  lines[progressRow] = progressLine;

  // Footer status.
  const modeText = clean(opts.info.mode);
  const modelText = clean(opts.info.model);
  const effortText = opts.info.effort ? clean(opts.info.effort) : "";
  const cacheText = opts.info.cache ? clean(opts.info.cache) : "";
  const metaLeft = `${style.accent(modelText)}${style.muted(`${effortText ? ` · effort ${effortText}` : ""}${cacheText ? ` · ${cacheText}` : ""} · ${modeText}`)}`;
  let contextText = opts.info.context ? clean(opts.info.context) : "";
  let leftPlain: string;
  let leftStyled: string;
  if (questionActive) {
    leftPlain = opts.question!.hint;
    leftStyled = style.muted(leftPlain);
  } else if (opts.updating) {
    const frame = SPINNER[opts.spinner % SPINNER.length] ?? "-";
    const label = "updating... · ctrl+c cancel";
    leftPlain = `${frame} ${label}`;
    leftStyled = `${style.accent(frame)} ${style.muted(label)}`;
  } else if (opts.busy) {
    const frame = SPINNER[opts.spinner % SPINNER.length] ?? "-";
    const elapsed =
      opts.busyElapsedMs !== undefined && Number.isFinite(opts.busyElapsedMs) && opts.busyElapsedMs > 0
        ? ` · ${formatDuration(opts.busyElapsedMs)}`
        : "";
    if (opts.retryInfo) {
      const notice = `retry ${opts.retryInfo.attempt}/${opts.retryInfo.maxRetries} in ${formatDuration(opts.retryInfo.delayMs)}${opts.retryInfo.status ? ` (HTTP ${opts.retryInfo.status})` : ""}`;
      leftPlain = `${frame} ${notice} · ctrl+c interrupt${elapsed}`;
      leftStyled = `${style.accent(frame)} ${style.warn(notice)}${style.muted(` · ctrl+c interrupt${elapsed}`)}`;
    } else {
      const name = opts.activeTool ? clean(opts.activeTool.name) : "";
      const extra = opts.activeToolCount && opts.activeToolCount > 1 ? ` +${opts.activeToolCount - 1} more` : "";
      const label = name ? `${name}${extra} running... · ctrl+c interrupt${elapsed}` : `working... · ctrl+c interrupt${elapsed}`;
      leftPlain = `${frame} ${label}`;
      leftStyled = `${style.accent(frame)} ${style.muted(label)}`;
    }
  } else if (opts.menu) {
    leftPlain = opts.menu.hint;
    leftStyled = style.muted(opts.menu.hint);
  } else if (opts.hintArmed) {
    leftPlain = "Press Ctrl-C again to exit";
    leftStyled = style.warn(leftPlain);
  } else if (offset > 0) {
    const label = `scrolled ${offset} ${offset === 1 ? "line" : "lines"} · PgDn bottom`;
    leftPlain = `^ ${label}`;
    leftStyled = `${style.accent("^")} ${style.muted(label)}`;
  } else if (commandPaletteMatches.length > 0) {
    leftPlain = commandPaletteMatches.length === 1 ? `tab complete · ${commandPaletteMatches[0]!.name}` : `tab complete · ${commandPaletteMatches.length} commands`;
    leftStyled = style.muted(leftPlain);
  } else {
    leftPlain = `${clean(opts.info.model)}${effortText ? ` · effort ${effortText}` : ""}${cacheText ? ` · ${cacheText}` : ""} · ${modeText} · ? /help`;
    leftStyled = metaLeft + style.muted(" · ? /help");
  }
  let rightWidth = displayWidth(contextText);
  let leftWidth = displayWidth(leftPlain);
  const footerAvailable = Math.max(0, cols - MARGIN * 2);
  if (leftWidth + rightWidth + 1 > footerAvailable) {
    const maxLeft = Math.max(0, footerAvailable - rightWidth - 1);
    if (maxLeft <= 0) {
      leftPlain = "";
      leftStyled = "";
      leftWidth = 0;
    } else {
      leftPlain = truncateToWidth(leftPlain, maxLeft);
      leftStyled = style.muted(leftPlain);
      leftWidth = displayWidth(leftPlain);
    }
  }
  if (rightWidth > footerAvailable) {
    contextText = truncateToWidth(contextText, footerAvailable);
    rightWidth = displayWidth(contextText);
  }
  const contextStyled = !contextText
    ? ""
    : opts.info.contextTone === "err"
      ? style.err(contextText)
      : opts.info.contextTone === "warn"
        ? style.warn(contextText)
        : style.muted(contextText);
  const gap = Math.max(0, footerAvailable - leftWidth - rightWidth);
  lines[footerRow] = `${margin}${leftStyled}${" ".repeat(gap)}${contextStyled}`;

  return {
    lines,
    cursorRow,
    cursorCol,
    cursorVisible,
    transcriptHeight,
    scrollOffset: offset,
  };
}
