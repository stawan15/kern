import type { ToolApprovalRequest } from "../types.ts";
import { sanitizeTerminalText } from "../util/format.ts";
import { displayWidth, truncateToWidth, wrapAnsiLine } from "./ansi.ts";
import type { Style } from "./style.ts";

export interface ApprovalKey {
  name: string;
  text?: string;
}

export interface ApprovalPanel {
  lines: string[];
  hint: string;
  focus: number;
  errorLine?: number;
}

export type ApprovalKeyResult = "approve" | "all" | "deny" | "interrupt" | "update";

/** Compact borderless confirmation prompt for ask-mode tools. */
export class ApprovalPromptModel {
  constructor(readonly request: ToolApprovalRequest) {}

  handleKey(key: ApprovalKey): ApprovalKeyResult {
    if (key.name === "ctrl-c") return "interrupt";
    if (key.name === "esc") return "deny";
    if (key.name === "enter") return "approve";
    if (key.name === "text") {
      const text = (key.text ?? "").trim().toLowerCase();
      if (text === "y" || text === "yes") return "approve";
      if (text === "a" || text === "all") return "all";
      if (text === "n" || text === "no") return "deny";
    }
    return "update";
  }

  renderPanel(cols: number, style: Style): ApprovalPanel {
    const panelWidth = Math.max(10, Math.min(Math.max(10, Math.floor(cols)), 76));
    const contentWidth = Math.max(1, panelWidth - 2);
    const prefix = "  ";
    const lines: string[] = [`${prefix}${style.bold(style.accent("Approve tool"))}`];
    const focus = lines.length;
    const toolLine = `${sanitizeTerminalText(this.request.name)} · ${sanitizeTerminalText(this.request.target)}`;
    for (const line of wrapAnsiLine(toolLine, contentWidth)) {
      lines.push(`${prefix}${style.bold(style.accent(line))}`);
    }
    if (this.request.name === "bash" && typeof this.request.args.command === "string") {
      const command = sanitizeTerminalText(this.request.args.command).replace(/\s+/g, " ").trim();
      if (command) {
        const wrapped = wrapAnsiLine(command, contentWidth - 2);
        const shown = wrapped.slice(0, 3);
        for (const line of shown) lines.push(`${prefix}  ${style.muted(line)}`);
        if (wrapped.length > shown.length) {
          lines.push(`${prefix}  ${style.muted("... command truncated")}`);
        }
      }
    }
    const available = Math.max(1, cols - 4);
    const wide = "y/enter approve · a approve all this turn · n/esc deny · ctrl+c interrupt";
    const medium = "y/enter approve · a all this turn · n/esc deny · ctrl+c interrupt";
    const narrow = "y approve · a all · n deny · ctrl+c";
    const hint =
      displayWidth(wide) <= available
        ? wide
        : displayWidth(medium) <= available
          ? medium
          : displayWidth(narrow) <= available
            ? narrow
            : truncateToWidth(narrow, available);
    return { lines, hint, focus };
  }
}

type ApprovalOutcome = { approved: boolean } | { error: Error };

/**
 * Owns one pending ask-mode approval: promise settlement, abort cleanup, and
 * keyboard handoff. "approve all" lasts for the rest of the current turn.
 */
export class ApprovalHost {
  model?: ApprovalPromptModel;
  allowAllThisTurn = false;
  private pending:
    | {
        resolve: (approved: boolean) => void;
        reject: (error: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      }
    | undefined;

  constructor(private readonly onChange?: () => void) {}

  get active(): boolean {
    return Boolean(this.model || this.pending);
  }

  resetTurn(): void {
    this.allowAllThisTurn = false;
  }

  private notify(): void {
    this.onChange?.();
  }

  private finish(outcome: ApprovalOutcome): boolean {
    const pending = this.pending;
    const hadModel = this.model !== undefined;
    this.model = undefined;
    this.pending = undefined;
    if (pending) {
      if (pending.signal && pending.onAbort) {
        pending.signal.removeEventListener("abort", pending.onAbort);
      }
      if ("approved" in outcome) pending.resolve(outcome.approved);
      else pending.reject(outcome.error);
    }
    return hadModel || pending !== undefined;
  }

  ask(request: ToolApprovalRequest, signal?: AbortSignal): Promise<boolean> {
    if (this.allowAllThisTurn) return Promise.resolve(true);
    return new Promise<boolean>((resolve, reject) => {
      if (this.active) {
        reject(new Error("another approval is already active"));
        return;
      }
      if (signal?.aborted) {
        reject(new Error("approval interrupted"));
        return;
      }
      const onAbort = () => {
        if (this.pending?.onAbort !== onAbort) return;
        this.finish({ error: new Error("approval interrupted") });
        this.notify();
      };
      this.model = new ApprovalPromptModel(request);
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

  handleKey(key: ApprovalKey): "approved" | "denied" | "interrupted" | "update" | "inactive" {
    const model = this.model;
    if (!model) return "inactive";
    const result = model.handleKey(key);
    if (result === "approve") {
      this.finish({ approved: true });
      this.notify();
      return "approved";
    }
    if (result === "all") {
      this.allowAllThisTurn = true;
      this.finish({ approved: true });
      this.notify();
      return "approved";
    }
    if (result === "deny") {
      this.finish({ approved: false });
      this.notify();
      return "denied";
    }
    if (result === "interrupt") {
      this.finish({ error: new Error("approval interrupted") });
      this.notify();
      return "interrupted";
    }
    this.notify();
    return "update";
  }

  dispose(error = new Error("approval cancelled")): boolean {
    if (!this.active) return false;
    this.finish({ error });
    this.notify();
    return true;
  }
}
