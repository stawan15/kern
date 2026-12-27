import type { QuestionSpec } from "../tools/question.ts";
import { sanitizeTerminalText } from "../util/format.ts";
import { displayWidth, graphemes, truncateToWidth, wrapAnsiLine } from "./ansi.ts";
import type { Style } from "./style.ts";

export interface QuestionKey {
  name: string;
  text?: string;
}

export type QuestionPromptResult =
  | { action: "update" }
  | { action: "submit"; answers: string[][] }
  | { action: "cancel" }
  | null;

export interface QuestionPanel {
  lines: string[];
  hint: string;
  focus: number;
}

export type QuestionHostKeyResult =
  | "inactive"
  | "update"
  | "submitted"
  | "dismissed"
  | "interrupted";

type QuestionOutcome = { answers: string[][] } | { error: Error };

const MAX_CUSTOM_GRAPHEMES = 4000;
const CUSTOM_LABEL = "Type your own answer";

function plainLine(value: string): string {
  return sanitizeTerminalText(value).replace(/[\r\n\t]+/g, " ").trim();
}

/**
 * Interactive form model for the question tool. One question is shown at a
 * time with its choices, plus a free-form answer row, mirroring OpenCode's
 * question flow in a small dependency-free state machine.
 */
export class QuestionPromptModel {
  readonly questions: QuestionSpec[];
  index = 0;
  optionIndex = 0;
  checked = new Set<string>();
  customMode = false;
  customChars: string[] = [];
  customCursor = 0;
  scrollOffset = 0;
  private manualScroll = false;
  private lastViewportHeight = 0;
  private lastMaxScroll = 0;
  private answers: string[][] = [];

  constructor(questions: QuestionSpec[]) {
    if (questions.length === 0) throw new Error("question prompt requires at least one question");
    this.questions = questions;
  }

  current(): QuestionSpec {
    return this.questions[this.index]!;
  }

  isCustomFocused(): boolean {
    return this.optionIndex === this.current().options.length;
  }

  private optionCount(): number {
    return this.current().options.length + 1;
  }

  private moveOption(delta: number): void {
    const count = this.optionCount();
    this.optionIndex = (this.optionIndex + delta + count) % count;
  }

  private toggleOption(): void {
    const question = this.current();
    if (question.multiple !== true || this.isCustomFocused()) return;
    const option = question.options[this.optionIndex];
    if (!option) return;
    if (this.checked.has(option.label)) this.checked.delete(option.label);
    else this.checked.add(option.label);
  }

  private insertCustom(text: string): void {
    const clean = sanitizeTerminalText(text.replace(/\r\n?/g, " ").replace(/[\n\t]+/g, " "));
    if (!clean) return;
    const before = this.customChars.slice(0, this.customCursor).join("");
    const after = this.customChars.slice(this.customCursor).join("");
    const next = graphemes(before + clean + after).slice(0, MAX_CUSTOM_GRAPHEMES);
    const cursorText = graphemes(before + clean).slice(0, next.length).join("");
    this.customChars = next;
    this.customCursor = graphemes(cursorText).length;
  }

  private deleteCustomBefore(): void {
    if (this.customCursor <= 0) return;
    this.customChars.splice(this.customCursor - 1, 1);
    this.customCursor--;
  }

  private deleteCustomAfter(): void {
    if (this.customCursor >= this.customChars.length) return;
    this.customChars.splice(this.customCursor, 1);
  }

  private acceptAnswer(answer: string[]): QuestionPromptResult {
    const cleaned = answer.map((entry) => entry.trim()).filter(Boolean);
    this.answers.push(cleaned);
    if (this.index + 1 < this.questions.length) {
      this.index++;
      this.optionIndex = 0;
      this.checked.clear();
      this.customMode = false;
      this.customChars = [];
      this.customCursor = 0;
      this.scrollOffset = 0;
      this.manualScroll = false;
      return { action: "update" };
    }
    return { action: "submit", answers: this.answers.map((entry) => [...entry]) };
  }

  customInput(): { text: string; cursor: number } | undefined {
    if (!this.customMode) return undefined;
    return { text: this.customChars.join(""), cursor: this.customCursor };
  }

  handleKey(key: QuestionKey): QuestionPromptResult {
    if (
      key.name === "pageup" ||
      key.name === "pagedown" ||
      key.name === "wheelup" ||
      key.name === "wheeldown"
    ) {
      if (this.lastMaxScroll > 0) {
        const page = key.name === "pageup" || key.name === "pagedown";
        const step = page ? Math.max(1, this.lastViewportHeight) : 3;
        const delta = key.name === "pageup" || key.name === "wheelup" ? -step : step;
        this.scrollOffset = Math.max(0, Math.min(this.lastMaxScroll, this.scrollOffset + delta));
        this.manualScroll = true;
      }
      return { action: "update" };
    }
    this.manualScroll = false;
    if (key.name === "esc") return { action: "cancel" };

    if (this.customMode) {
      switch (key.name) {
        case "enter": {
          const text = this.customChars.join("").trim();
          if (!text) return { action: "update" };
          const question = this.current();
          if (question.multiple === true) {
            const selected = question.options
              .map((option) => option.label)
              .filter((label) => this.checked.has(label));
            return this.acceptAnswer([...selected, text]);
          }
          return this.acceptAnswer([text]);
        }
        case "backspace":
          this.deleteCustomBefore();
          return { action: "update" };
        case "delete":
          this.deleteCustomAfter();
          return { action: "update" };
        case "left":
          this.customCursor = Math.max(0, this.customCursor - 1);
          return { action: "update" };
        case "right":
          this.customCursor = Math.min(this.customChars.length, this.customCursor + 1);
          return { action: "update" };
        case "home":
          this.customCursor = 0;
          return { action: "update" };
        case "end":
          this.customCursor = this.customChars.length;
          return { action: "update" };
        case "ctrl-u":
          this.customChars = [];
          this.customCursor = 0;
          return { action: "update" };
        case "ctrl-k":
          this.customChars = this.customChars.slice(0, this.customCursor);
          return { action: "update" };
        case "ctrl-w": {
          let start = this.customCursor;
          while (start > 0 && this.customChars[start - 1] === " ") start--;
          while (start > 0 && this.customChars[start - 1] !== " ") start--;
          this.customChars.splice(start, this.customCursor - start);
          this.customCursor = start;
          return { action: "update" };
        }
        case "text":
        case "paste":
          if (key.text) this.insertCustom(key.text);
          return { action: "update" };
        default:
          return { action: "update" };
      }
    }

    const question = this.current();
    if (key.name === "up") {
      this.moveOption(-1);
      return { action: "update" };
    }
    if (key.name === "down") {
      this.moveOption(1);
      return { action: "update" };
    }
    if (key.name === "home") {
      this.optionIndex = 0;
      return { action: "update" };
    }
    if (key.name === "end") {
      this.optionIndex = this.optionCount() - 1;
      return { action: "update" };
    }
    if (key.name === "space" || ((key.name === "text" || key.name === "paste") && (key.text ?? "").trim() === "")) {
      this.toggleOption();
      return { action: "update" };
    }
    if (key.name === "text" || key.name === "paste") {
      this.customMode = true;
      this.customChars = [];
      this.customCursor = 0;
      if (key.text) this.insertCustom(key.text);
      return { action: "update" };
    }
    if (key.name === "enter") {
      if (this.isCustomFocused()) {
        this.customMode = true;
        this.customChars = [];
        this.customCursor = 0;
        return { action: "update" };
      }
      const option = question.options[this.optionIndex];
      if (!option) return { action: "update" };
      if (question.multiple === true) {
        if (this.checked.size === 0) this.checked.add(option.label);
        const selected = question.options
          .map((entry) => entry.label)
          .filter((label) => this.checked.has(label));
        return this.acceptAnswer(selected.length > 0 ? selected : [option.label]);
      }
      return this.acceptAnswer([option.label]);
    }
    return null;
  }

  private renderHint(cols: number, maxScroll: number): string {
    const available = Math.max(1, cols - 4);
    const question = this.current();
    let full: string;
    let short: string;
    if (this.customMode) {
      full = "type answer · enter submit · esc dismiss · ctrl+c";
      short = "enter submit · esc · ctrl+c";
    } else if (question.multiple === true) {
      full = "up/down move · space toggle · enter confirm · type custom · esc · ctrl+c";
      short = "↑↓ · space · enter · esc · ctrl+c";
    } else {
      full = "up/down move · enter select · type custom · esc dismiss · ctrl+c";
      short = "↑↓ move · enter · esc · ctrl+c";
    }
    let hint = displayWidth(full) <= available ? full : short;
    if (maxScroll > 0) {
      const withScroll = `${hint} · pgup/pgdn`;
      if (displayWidth(withScroll) <= available) hint = withScroll;
    }
    return displayWidth(hint) <= available ? hint : truncateToWidth(hint, available);
  }

  renderPanel(cols: number, style: Style, viewportHeight?: number): QuestionPanel {
    const question = this.current();
    const panelWidth = Math.max(10, Math.min(Math.max(10, Math.floor(cols)), 76));
    const innerWidth = Math.max(1, panelWidth - 4);
    const border = (text: string) => style.border(text);
    const rawTitle =
      this.questions.length > 1
        ? `Question ${this.index + 1}/${this.questions.length} · ${question.header}`
        : question.header;
    const titleText = truncateToWidth(plainLine(rawTitle), Math.max(1, panelWidth - 5));
    const topDashes = Math.max(0, panelWidth - displayWidth(titleText) - 5);
    const lines: string[] = [
      `${border("┌─")} ${style.bold(style.accent(titleText))} ${border(`${"─".repeat(topDashes)}┐`)}`,
    ];
    let focus = 0;

    const addPlainRow = (plain: string, tone?: (text: string) => string, isFocus = false): void => {
      if (isFocus) focus = lines.length;
      const clean = sanitizeTerminalText(plain).replace(/\t/g, "    ");
      const wrapped = clean === "" ? [""] : wrapAnsiLine(clean, innerWidth);
      for (const line of wrapped) {
        const pad = " ".repeat(Math.max(0, innerWidth - displayWidth(line)));
        const styled = tone ? tone(line) : line;
        lines.push(`${border("│")} ${styled}${pad} ${border("│")}`);
      }
    };
    const addWrappedRow = (text: string, tone?: (line: string) => string, isFocus = false): void => {
      if (isFocus) focus = lines.length;
      const clean = plainLine(text);
      const wrapped = clean === "" ? [""] : wrapAnsiLine(clean, innerWidth);
      for (const line of wrapped) {
        const pad = " ".repeat(Math.max(0, innerWidth - displayWidth(line)));
        const styled = tone ? tone(line) : line;
        lines.push(`${border("│")} ${styled}${pad} ${border("│")}`);
      }
      if (wrapped.length === 0) addPlainRow("");
    };

    addWrappedRow(question.question, (line) => style.bold(line));
    addPlainRow("");

    question.options.forEach((option, index) => {
      const focused = this.optionIndex === index;
      const marker = question.multiple === true ? (this.checked.has(option.label) ? "[x] " : "[ ] ") : "";
      addWrappedRow(
        `${focused ? ">" : " "} ${marker}${option.label}`,
        focused ? (line) => style.bold(style.accent(line)) : undefined,
        focused,
      );
      if (option.description) {
        addWrappedRow(`      ${option.description}`, (line) => style.muted(line));
      }
    });

    const customFocused = this.isCustomFocused();
    addWrappedRow(
      `${customFocused ? ">" : " "} ${CUSTOM_LABEL}`,
      customFocused ? (line) => style.bold(style.accent(line)) : (line) => style.muted(line),
      customFocused,
    );
    if (this.customMode) {
      addWrappedRow("  Type below and press Enter to submit", (line) => style.muted(line));
    }

    lines.push(`${border("└")}${border("─".repeat(Math.max(0, panelWidth - 2)))}${border("┘")}`);

    const viewHeight =
      viewportHeight !== undefined && Number.isFinite(viewportHeight)
        ? Math.max(1, Math.floor(viewportHeight))
        : 0;
    const maxScroll = viewHeight > 0 ? Math.max(0, lines.length - viewHeight) : 0;
    this.lastViewportHeight = viewHeight;
    this.lastMaxScroll = maxScroll;
    if (viewHeight > 0) {
      if (!this.manualScroll) {
        if (focus < this.scrollOffset) this.scrollOffset = focus;
        else if (focus >= this.scrollOffset + viewHeight) this.scrollOffset = focus - viewHeight + 1;
      }
      this.scrollOffset = Math.max(0, Math.min(maxScroll, this.scrollOffset));
    } else {
      this.scrollOffset = 0;
    }
    const visibleLines =
      viewHeight > 0 ? lines.slice(this.scrollOffset, this.scrollOffset + viewHeight) : lines;
    const visibleFocus = Math.max(
      0,
      Math.min(Math.max(0, visibleLines.length - 1), focus - this.scrollOffset),
    );

    return {
      lines: visibleLines,
      hint: this.renderHint(cols, maxScroll),
      focus: visibleFocus,
    };
  }
}

/**
 * Owns one pending question request: promise settlement, abort-listener
 * cleanup, and keyboard handoff to the active QuestionPromptModel. Keeping
 * this separate from the TUI makes dismissal/interrupt/cleanup testable.
 */
export class QuestionHost {
  prompt?: QuestionPromptModel;
  private pending:
    | {
        resolve: (answers: string[][]) => void;
        reject: (error: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      }
    | undefined;

  constructor(private readonly onChange?: () => void) {}

  get active(): boolean {
    return Boolean(this.prompt || this.pending);
  }

  private notify(): void {
    this.onChange?.();
  }

  private finish(outcome: QuestionOutcome): boolean {
    const pending = this.pending;
    const hadPrompt = this.prompt !== undefined;
    this.prompt = undefined;
    this.pending = undefined;
    if (pending) {
      if (pending.signal && pending.onAbort) {
        pending.signal.removeEventListener("abort", pending.onAbort);
      }
      if ("answers" in outcome) pending.resolve(outcome.answers);
      else pending.reject(outcome.error);
    }
    return hadPrompt || pending !== undefined;
  }

  ask(questions: QuestionSpec[], signal?: AbortSignal): Promise<string[][]> {
    return new Promise<string[][]>((resolve, reject) => {
      if (this.active) {
        reject(new Error("another question is already active"));
        return;
      }
      if (signal?.aborted) {
        reject(new Error("question interrupted"));
        return;
      }
      const prompt = new QuestionPromptModel(questions);
      const onAbort = () => {
        if (this.pending?.onAbort !== onAbort) return;
        this.finish({ error: new Error("question interrupted") });
        this.notify();
      };
      this.prompt = prompt;
      this.pending = {
        resolve,
        reject,
        ...(signal ? { signal } : {}),
        onAbort,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.notify();
    });
  }

  handleKey(key: QuestionKey): QuestionHostKeyResult {
    const prompt = this.prompt;
    if (!prompt) return "inactive";
    if (key.name === "ctrl-c") {
      this.finish({ error: new Error("question interrupted") });
      this.notify();
      return "interrupted";
    }
    const result = prompt.handleKey(key);
    if (result?.action === "submit") {
      this.finish({ answers: result.answers });
      this.notify();
      return "submitted";
    }
    if (result?.action === "cancel") {
      this.finish({ error: new Error("The user dismissed the question") });
      this.notify();
      return "dismissed";
    }
    this.notify();
    return "update";
  }

  /** Rejects any pending question and removes abort listeners; used on cleanup. */
  dispose(error = new Error("question cancelled")): boolean {
    if (!this.active) return false;
    this.finish({ error });
    this.notify();
    return true;
  }
}
