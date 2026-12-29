import {
  cleanSessionName,
  type SessionSummary,
} from "../session.ts";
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

export type SessionFilterScope = "all" | "workspace" | "recent";

const MAX_NAME_GRAPHEMES = 60;
const MAX_QUERY_GRAPHEMES = 80;
const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function formatStamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Keyboard overlay for listing, searching, resuming, renaming and deleting saved sessions. */
export class SessionMenu {
  mode: "list" | "rename";
  selected = 0;
  loading: boolean;
  sessions: SessionSummary[] = [];
  error?: string;
  currentId?: string;
  renameInput = "";
  confirmDeleteId?: string;
  query = "";
  searching = false;
  scope: SessionFilterScope = "all";
  private readonly cwd?: string;
  private readonly now: () => number;

  constructor(
    opts: {
      currentId?: string;
      loading?: boolean;
      cwd?: string;
      query?: string;
      now?: () => number;
    } = {},
  ) {
    this.loading = Boolean(opts.loading);
    if (opts.currentId) this.currentId = opts.currentId;
    if (opts.cwd) this.cwd = opts.cwd;
    this.now = opts.now ?? (() => Date.now());
    const initialQuery = opts.query?.trim();
    if (initialQuery) {
      this.query = graphemes(sanitizeTerminalText(initialQuery).replace(/[\r\n\t]+/g, " "))
        .slice(0, MAX_QUERY_GRAPHEMES)
        .join("");
      this.searching = true;
    }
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

  private scopeOptions(): SessionFilterScope[] {
    return this.cwd ? ["all", "workspace", "recent"] : ["all", "recent"];
  }

  /** Sessions matching the active scope and search query, in store order. */
  visibleSessions(): SessionSummary[] {
    const terms = this.query
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 0);
    const cutoff = this.now() - RECENT_WINDOW_MS;
    return this.sessions.filter((session) => {
      if (this.scope === "workspace" && session.cwd !== this.cwd) return false;
      if (this.scope === "recent" && session.updated < cutoff) return false;
      if (terms.length === 0) return true;
      const haystack = [
        session.id,
        session.name ?? "",
        session.provider,
        session.model,
        session.cwd,
        session.preview ?? "",
        formatStamp(session.updated),
        session.created,
      ]
        .join(" ")
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  private clampSelection(): void {
    const count = this.visibleSessions().length;
    if (count === 0) this.selected = 0;
    else this.selected = Math.max(0, Math.min(this.selected, count - 1));
  }

  private selectedSession(): SessionSummary | undefined {
    this.clampSelection();
    return this.visibleSessions()[this.selected];
  }

  private clearSearch(): void {
    this.query = "";
    this.searching = false;
    this.selected = 0;
    this.error = undefined;
    this.confirmDeleteId = undefined;
  }

  hint(): string {
    if (this.loading) return "loading sessions... esc close";
    if (this.mode === "rename") return "type name · enter save · esc back";
    if (this.confirmDeleteId) return "press d again to delete · esc cancel";
    if (this.searching || this.query) {
      return `type to search · esc clear · tab filter: ${this.scope} · up/down enter resume`;
    }
    return `type or / search · tab filter: ${this.scope} · up/down move · enter resume · r rename · d delete · esc close`;
  }

  private cycleScope(): void {
    const options = this.scopeOptions();
    const current = options.indexOf(this.scope);
    this.scope = options[(current + 1) % options.length] ?? "all";
    this.selected = 0;
    this.confirmDeleteId = undefined;
    this.error = undefined;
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
        let name: string;
        try {
          name = cleanSessionName(this.renameInput);
        } catch (error) {
          this.error = error instanceof Error ? error.message : String(error);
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
      if (this.searching || this.query) {
        this.clearSearch();
        return null;
      }
      return { action: "close" };
    }
    if (key.name === "tab") {
      this.cycleScope();
      return null;
    }
    if (key.name === "backspace") {
      if (this.query) {
        const parts = graphemes(this.query);
        parts.pop();
        this.query = parts.join("");
        this.selected = 0;
        this.confirmDeleteId = undefined;
        if (!this.query) this.searching = false;
      } else if (this.searching) {
        this.searching = false;
      }
      return null;
    }
    if (key.name === "ctrl-u") {
      if (this.query || this.searching) this.clearSearch();
      return null;
    }

    const visible = this.visibleSessions();
    if (visible.length === 0) {
      if (key.name === "text" || key.name === "paste") {
        const clean = sanitizeTerminalText((key.text ?? "").replace(/[\r\n\t]+/g, " "));
        if (clean) {
          this.searching = true;
          this.query = graphemes(this.query + clean).slice(0, MAX_QUERY_GRAPHEMES).join("");
          this.selected = 0;
        }
      }
      return null;
    }
    if (key.name === "up") {
      this.selected = (this.selected - 1 + visible.length) % visible.length;
      this.confirmDeleteId = undefined;
      return null;
    }
    if (key.name === "down") {
      this.selected = (this.selected + 1) % visible.length;
      this.confirmDeleteId = undefined;
      return null;
    }
    if (key.name === "home") {
      this.selected = 0;
      this.confirmDeleteId = undefined;
      return null;
    }
    if (key.name === "end") {
      this.selected = visible.length - 1;
      this.confirmDeleteId = undefined;
      return null;
    }
    const session = this.selectedSession();
    if (!session) return null;
    if (key.name === "enter") return { action: "resume", id: session.id };
    if (!this.searching && !this.query && key.name === "text" && key.text === "r") {
      this.mode = "rename";
      this.renameInput = "";
      this.error = undefined;
      this.confirmDeleteId = undefined;
      return null;
    }
    if (!this.searching && !this.query && key.name === "text" && key.text === "d") {
      if (this.confirmDeleteId === session.id) {
        this.confirmDeleteId = undefined;
        this.error = undefined;
        return { action: "delete", id: session.id };
      }
      this.confirmDeleteId = session.id;
      this.error = undefined;
      return null;
    }
    if (key.name === "text" || key.name === "paste") {
      const raw = key.text ?? "";
      if (!this.searching && !this.query && key.name === "text" && raw === "/") {
        this.searching = true;
        return null;
      }
      const clean = sanitizeTerminalText(raw.replace(/[\r\n\t]+/g, " "));
      if (!clean) return null;
      this.searching = true;
      this.query = graphemes(this.query + clean).slice(0, MAX_QUERY_GRAPHEMES).join("");
      this.selected = 0;
      this.confirmDeleteId = undefined;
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
        const visible = this.visibleSessions();
        if (this.query || this.scope !== "all" || this.searching) {
          const label = `filter: ${this.scope}${this.query ? ` · "${this.query}"` : ""}`;
          addRow(label, "muted");
        }
        if (visible.length === 0) {
          addRow("(no matching sessions)", "muted");
        } else {
          this.clampSelection();
          visible.forEach((session, index) => {
            const selected = index === this.selected;
            const marks = `${selected ? ">" : " "}${session.id === this.currentId ? "*" : " "}`;
            const name = session.name ? `  "${session.name}"` : "";
            const stamp = formatStamp(session.updated);
            const row = `${marks} ${session.id}${name}  ${session.provider || "?"}/${session.model || "?"}  ${session.messages} msg${stamp ? `  ${stamp}` : ""}`;
            addRow(row, selected ? "selected" : "normal", selected);
          });
          const selectedSession = this.selectedSession();
          if (selectedSession?.preview) {
            addRow(`preview: ${selectedSession.preview}`, "muted");
          }
        }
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
