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
      return { action: "update" };
    }
    return { action: "submit", answers: this.answers.map((entry) => [...entry]) };
  }

  customInput(): { text: string; cursor: number } | undefined {
    if (!this.customMode) return undefined;
    return { text: this.customChars.join(""), cursor: this.customCursor };
  }

  handleKey(key: QuestionKey): QuestionPromptResult {
    if (key.name === "esc") return { action: "cancel" };

    if (this.customMode) {
      switch (key.name) {
        case "enter": {
          const text = this.customChars.join("").trim();
          if (!text) return { action: "update" };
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
        case "ctrl-u":
          this.customCursor = 0;
          if (key.name === "ctrl-u") this.customChars = [];
          return { action: "update" };
        case "end":
          this.customCursor = this.customChars.length;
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

  renderPanel(cols: number, style: Style): QuestionPanel {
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

    let hint: string;
    if (this.customMode) hint = "type your answer · enter submit · esc dismiss";
    else if (question.multiple === true) hint = "up/down move · space toggle · enter confirm · esc dismiss";
    else hint = "up/down move · enter select · type for custom answer · esc dismiss";

    return { lines, hint, focus };
  }
}
