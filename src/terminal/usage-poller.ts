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
 * Switching providers aborts in-flight work and clears stale data; refreshes
 * are serialized so slow responses cannot overwrite newer state.
 */
export class UsagePoller {
  private timer: ReturnType<typeof setInterval> | undefined;
  private controller: AbortController | undefined;
  private activeProvider: string | undefined;
  private snapshot: UsageSnapshot | undefined;
  private error: string | undefined;
  private inFlight: Promise<void> | undefined;
  private disposed = false;

  constructor(private readonly opts: UsagePollerOptions) {}

  get state(): UsagePollerState {
    return {
      ...(this.snapshot ? { snapshot: this.snapshot } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  start(): void {
    if (this.disposed) return;
    this.sync();
  }

  sync(): void {
    if (this.disposed || this.opts.isDone?.()) {
      this.stop();
      this.snapshot = undefined;
      this.error = undefined;
      return;
    }
    const provider = this.opts.getProvider();
    if (provider !== "opencode-go") {
      const hadData =
        this.activeProvider !== undefined || this.snapshot !== undefined || this.error !== undefined;
      this.stop();
      this.snapshot = undefined;
      this.error = undefined;
      if (hadData) this.opts.onUpdate(this.state);
      return;
    }
    if (this.activeProvider === "opencode-go" && this.timer) {
      // Resynchronize callers (for example after /provider opencode-go <model>).
      this.opts.onUpdate(this.state);
      return;
    }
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

  refreshNow(): Promise<void> {
    if (this.disposed || this.opts.isDone?.()) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    let task: Promise<void>;
    task = this.performRefresh().finally(() => {
      if (this.inFlight === task) this.inFlight = undefined;
    });
    this.inFlight = task;
    return task;
  }

  private async performRefresh(): Promise<void> {
    if (this.disposed || this.opts.isDone?.()) return;
    if (this.activeProvider !== "opencode-go") return;
    const provider = this.activeProvider;
    if (!this.controller) this.controller = new AbortController();
    const controller = this.controller;
    try {
      const snapshot = await this.opts.fetch(provider, controller.signal);
      if (
        this.disposed ||
        this.activeProvider !== provider ||
        controller.signal.aborted ||
        this.opts.isDone?.()
      ) {
        return;
      }
      this.snapshot = snapshot;
      this.error = undefined;
      this.opts.onUpdate(this.state);
    } catch (error) {
      if (
        this.disposed ||
        this.activeProvider !== provider ||
        controller.signal.aborted ||
        this.opts.isDone?.()
      ) {
        return;
      }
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
    this.inFlight = undefined;
    this.activeProvider = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.snapshot = undefined;
    this.error = undefined;
  }
}
