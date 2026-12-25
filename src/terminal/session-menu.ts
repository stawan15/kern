import type { SessionSummary } from "../session.ts";
import { sanitizeTerminalText } from "../util/format.ts";
import { displayWidth, graphemes, truncateToWidth } from "./ansi.ts";
import type { Style } from "./style.ts";

export interface SessionMenuKey {
  name: string;
  text?: string;
}

export type SessionMenuAction =
  | { action: "close" }
  | { action: "resume"; id: string }
  | { action: "rename"; id: string; name: string }
  | { action: "delete"; id: string }
  | null;

export interface SessionMenuPanel {
  lines: string[];
  focus: number;
  hint: string;
  errorLine?: number;
}

const MAX_NAME_GRAPHEMES = 60;

function formatStamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Keyboard overlay for listing, resuming, renaming and deleting saved sessions. */
export class SessionMenu {
  mode: "list" | "rename";
  selected = 0;
  loading: boolean;
  sessions: SessionSummary[] = [];
  error?: string;
  currentId?: string;
  renameInput = "";
  confirmDeleteId?: string;

  constructor(opts: { currentId?: string; loading?: boolean } = {}) {
    this.loading = Boolean(opts.loading);
    if (opts.currentId) this.currentId = opts.currentId;
    this.mode = "list";
  }

  setError(message: string): void {
    this.error = sanitizeTerminalText(message).replace(/[\r\n\t]+/g, " ");
    this.loading = false;
    this.confirmDeleteId = undefined;
  }

  setSessions(sessions: SessionSummary[]): void {
    this.sessions = [...sessions];
    this.loading = false;
    this.error = undefined;
    this.clampSelection();
  }

  setLoading(loading: boolean): void {
    this.loading = loading;
  }

  private clampSelection(): void {
    if (this.sessions.length === 0) this.selected = 0;
    else this.selected = Math.max(0, Math.min(this.selected, this.sessions.length - 1));
  }

  private selectedSession(): SessionSummary | undefined {
    this.clampSelection();
    return this.sessions[this.selected];
  }

  hint(): string {
    if (this.loading) return "loading sessions... esc close";
    if (this.mode === "rename") return "type name · enter save · esc back";
    if (this.confirmDeleteId) return "press d again to delete · esc cancel";
    return "up/down move · enter resume · r rename · d delete · esc close";
  }

  handleKey(key: SessionMenuKey): SessionMenuAction {
    if (key.name === "ctrl-c") return { action: "close" };
    if (this.loading) {
      if (key.name === "esc") return { action: "close" };
      return null;
    }
    if (this.mode === "rename") {
      if (key.name === "esc") {
        this.mode = "list";
        this.renameInput = "";
        this.error = undefined;
        return null;
      }
      if (key.name === "enter") {
        const session = this.selectedSession();
        if (!session) return null;
        const name = this.renameInput.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
        if (!name) {
          this.error = "session name is required";
          return null;
        }
        if (name.length > MAX_NAME_GRAPHEMES) {
          this.error = `session name is too long (limit ${MAX_NAME_GRAPHEMES})`;
          return null;
        }
        this.error = undefined;
        this.mode = "list";
        this.renameInput = "";
        return { action: "rename", id: session.id, name };
      }
      if (key.name === "text" || key.name === "paste") {
        const clean = sanitizeTerminalText(key.text ?? "").replace(/[\r\n\t]+/g, " ");
        if (!clean) return null;
        this.renameInput = graphemes(this.renameInput + clean)
          .slice(0, MAX_NAME_GRAPHEMES)
          .join("");
        this.error = undefined;
        return null;
      }
      if (key.name === "backspace") {
        const parts = graphemes(this.renameInput);
        parts.pop();
        this.renameInput = parts.join("");
        return null;
      }
      if (key.name === "ctrl-u") {
        this.renameInput = "";
        this.error = undefined;
        return null;
      }
      return null;
    }

    if (key.name === "esc") {
      if (this.confirmDeleteId) {
        this.confirmDeleteId = undefined;
        this.error = undefined;
        return null;
      }
      return { action: "close" };
    }
    if (this.sessions.length === 0) return null;
    if (key.name === "up") {
      this.selected = (this.selected - 1 + this.sessions.length) % this.sessions.length;
      this.confirmDeleteId = undefined;
      return null;
    }
    if (key.name === "down") {
      this.selected = (this.selected + 1) % this.sessions.length;
      this.confirmDeleteId = undefined;
      return null;
    }
    if (key.name === "home") {
      this.selected = 0;
      this.confirmDeleteId = undefined;
      return null;
    }
    if (key.name === "end") {
      this.selected = this.sessions.length - 1;
      this.confirmDeleteId = undefined;
      return null;
    }
    const session = this.selectedSession();
    if (!session) return null;
    if (key.name === "enter") return { action: "resume", id: session.id };
    if (key.name === "text" && key.text === "r") {
      this.mode = "rename";
      this.renameInput = "";
      this.error = undefined;
      this.confirmDeleteId = undefined;
      return null;
    }
    if (key.name === "text" && key.text === "d") {
      if (this.confirmDeleteId === session.id) {
        this.confirmDeleteId = undefined;
        this.error = undefined;
        return { action: "delete", id: session.id };
      }
      this.confirmDeleteId = session.id;
      this.error = undefined;
      return null;
    }
    return null;
  }

  renderPanel(cols: number, style: Style): SessionMenuPanel {
    const panelWidth = Math.max(10, Math.min(Math.max(10, Math.floor(cols)), 76));
    const innerWidth = Math.max(1, panelWidth - 4);
    const border = (text: string) => style.border(text);
    const title = this.mode === "rename" ? "Rename session" : "Sessions";
    const titleText = truncateToWidth(title, Math.max(1, panelWidth - 5));
    const topDashes = Math.max(0, panelWidth - displayWidth(titleText) - 5);
    const lines = [
      `${border("┌─")} ${style.bold(style.accent(titleText))} ${border(`${"─".repeat(topDashes)}┐`)}`,
    ];
    let focus = 0;
    let errorLine: number | undefined;
    const addRow = (
      plain: string,
      kind: "normal" | "selected" | "error" | "muted" | "warn" = "normal",
      isFocus = false,
    ) => {
      const clean = truncateToWidth(
        sanitizeTerminalText(plain).replace(/[\r\n\t]+/g, " "),
        innerWidth,
      );
      const styled =
        kind === "selected"
          ? style.bold(style.accent(clean))
          : kind === "error"
            ? style.err(clean)
            : kind === "warn"
              ? style.warn(clean)
              : kind === "muted"
                ? style.muted(clean)
                : clean;
      const pad = " ".repeat(Math.max(0, innerWidth - displayWidth(clean)));
      if (isFocus) focus = lines.length;
      if (kind === "error") errorLine = lines.length;
      lines.push(`${border("│")} ${styled}${pad} ${border("│")}`);
    };

    if (this.mode === "rename") {
      const session = this.selectedSession();
      addRow(`session: ${session?.id ?? ""}`, "muted");
      if (session?.name) addRow(`current name: ${session.name}`, "muted");
      addRow(`new name: ${this.renameInput || "(type a name)"}`, "selected", true);
      if (this.error) addRow(this.error, "error");
    } else {
      if (this.loading) {
        addRow("loading sessions...", "muted");
      } else if (this.sessions.length === 0) {
        addRow("(no saved sessions)", "muted");
      } else {
        this.clampSelection();
        this.sessions.forEach((session, index) => {
          const selected = index === this.selected;
          const marks = `${selected ? ">" : " "}${session.id === this.currentId ? "*" : " "}`;
          const name = session.name ? `  "${session.name}"` : "";
          const stamp = formatStamp(session.updated);
          const row = `${marks} ${session.id}${name}  ${session.provider || "?"}/${session.model || "?"}  ${session.messages} msg${stamp ? `  ${stamp}` : ""}`;
          addRow(row, selected ? "selected" : "normal", selected);
        });
      }
      if (this.confirmDeleteId) {
        addRow(`delete ${this.confirmDeleteId}? press d again · esc cancels`, "warn");
      }
      if (this.error) addRow(this.error, "error");
    }
    lines.push(border(`└${"─".repeat(Math.max(0, panelWidth - 2))}┘`));
    return {
      lines,
      focus,
      hint: this.hint(),
      ...(errorLine !== undefined ? { errorLine } : {}),
    };
  }
}
