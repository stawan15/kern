import { sanitizeTerminalText } from "../util/format.ts";
import type { UsageSnapshot } from "../usage.ts";

export interface UsagePollerState {
  snapshot?: UsageSnapshot;
  error?: string;
}

export interface UsagePollerOptions {
  fetch: (provider: string, signal?: AbortSignal) => Promise<UsageSnapshot>;
  getProvider: () => string;
  onUpdate: (state: UsagePollerState) => void;
  intervalMs?: number;
  isDone?: () => boolean;
}

/**
 * Polls OpenCode Go quota only while the active provider is opencode-go.
 * Switching providers aborts in-flight work and clears stale data.
 */
export class UsagePoller {
  private timer: ReturnType<typeof setInterval> | undefined;
  private controller: AbortController | undefined;
  private activeProvider: string | undefined;
  private snapshot: UsageSnapshot | undefined;
  private error: string | undefined;

  constructor(private readonly opts: UsagePollerOptions) {}

  get state(): UsagePollerState {
    return {
      ...(this.snapshot ? { snapshot: this.snapshot } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  start(): void {
    this.sync();
  }

  sync(): void {
    const provider = this.opts.getProvider();
    if (provider !== "opencode-go") {
      const hadData =
        this.activeProvider !== undefined || this.snapshot !== undefined || this.error !== undefined;
      this.stop();
      this.activeProvider = undefined;
      this.snapshot = undefined;
      this.error = undefined;
      if (hadData) this.opts.onUpdate(this.state);
      return;
    }
    if (this.activeProvider === "opencode-go" && this.timer) return;
    this.stop();
    this.activeProvider = "opencode-go";
    this.snapshot = undefined;
    this.error = undefined;
    this.controller = new AbortController();
    void this.refreshNow();
    this.timer = setInterval(() => {
      void this.refreshNow();
    }, this.opts.intervalMs ?? 60_000);
  }

  async refreshNow(): Promise<void> {
    if (this.activeProvider !== "opencode-go") return;
    const provider = this.activeProvider;
    if (!this.controller) this.controller = new AbortController();
    const controller = this.controller;
    try {
      const snapshot = await this.opts.fetch(provider, controller.signal);
      if (this.activeProvider !== provider || controller.signal.aborted || this.opts.isDone?.()) return;
      this.snapshot = snapshot;
      this.error = undefined;
      this.opts.onUpdate(this.state);
    } catch (error) {
      if (this.activeProvider !== provider || controller.signal.aborted || this.opts.isDone?.()) return;
      this.error = sanitizeTerminalText(error instanceof Error ? error.message : String(error));
      this.opts.onUpdate(this.state);
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.controller) {
      this.controller.abort();
      this.controller = undefined;
    }
  }

  dispose(): void {
    this.stop();
  }
}
