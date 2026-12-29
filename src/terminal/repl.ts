import readline from "node:readline";
import type { Agent } from "../agent/loop.ts";
import { formatContextUsage } from "../context.ts";
import { exportTranscript } from "../export.ts";
import type { ModelFetchRequest, ModelListResult } from "../models.ts";
import {
  formatBrainRecentLines,
  formatBrainSearchLines,
  type BrainClient,
} from "../brain.ts";
import type { CustomProviderDef, ProviderChoice } from "../providers/index.ts";
import { ephemeralProviderSessionId, providerSessionId, type SessionStore, type SessionWriter } from "../session.ts";
import { errorMessage, formatRetryNotice, plural, sanitizeTerminalText } from "../util/format.ts";
import type { Effort, Mode, ToolApprovalRequest } from "../types.ts";
import {
  loadCustomCommands,
  resolveCustomCommand,
  type CustomCommand,
} from "../custom-commands.ts";
import { formatFallbackReason } from "../fallback.ts";
import { updateResultLines, type UpdateActionOptions, type UpdateResult } from "../update.ts";
import type { Style } from "./style.ts";
import {
  formatError,
  formatPrompt,
  formatReceipt,
  formatReplHelp,
  formatReplHint,
  formatToolLine,
  StreamRenderer,
} from "./transcript.ts";

export interface ReplRuntime {
  cwd: string;
  provider: string;
  model: string;
  baseUrl?: string;
  store: SessionStore;
  secrets: string[];
  session?: SessionWriter;
  noSession: boolean;
  allowSensitive: boolean;
  bashSandbox: boolean;
  effort?: Effort;
  listProviders?: () => ProviderChoice[];
  switchProvider?: (name: string, model?: string) => Promise<{ provider: string; model: string }>;
  addProvider?: (name: string, def: CustomProviderDef) => void;
  fetchModels?: (request: ModelFetchRequest, signal?: AbortSignal) => Promise<ModelListResult>;
  fetchProviderModels?: (
    providerName: string,
    signal?: AbortSignal,
    options?: { refresh?: boolean },
  ) => Promise<ModelListResult>;
  setSessionKey?: (envName: string, apiKey: string) => void;
  persistSessionKey?: (envName: string) => void;
  getSessionKey?: (envName: string) => string | undefined;
  clearSessionKey?: (envName: string) => void;
  rememberModel?: (providerName: string, model: string) => void;
  setProviderDefaultModel?: (providerName: string, model: string) => void;
  getContextLimit?: (providerName: string, model: string) => number | undefined;
  autoCompact?: boolean;
  /** Explicit update action wired to the self-updater (CLI runtime). */
  update?: (options?: UpdateActionOptions) => Promise<UpdateResult>;
  /** Saved startup auto-update preference and env override state. */
  getAutoUpdate?: () => boolean;
  autoUpdateEnvOverride?: () => boolean | undefined;
  setAutoUpdate?: (enabled: boolean) => void;
  /** Opt-in Second Brain client (enabled with --brain / KERN_BRAIN=1). */
  brain?: BrainClient;
  /** Sets or clears the fallback provider/model for this run. */
  setFallback?: (spec: string | undefined) => { name: string; model: string } | undefined;
}

export interface ReplOptions {
  agent: Agent;
  style: Style;
  errorStyle?: Style;
  banner: string;
  notes?: string[];
  runtime: ReplRuntime;
}

/**
 * Creates the replacement session before mutating the agent so a failed
 * session write leaves the current conversation intact.
 */
export async function clearReplConversation(opts: {
  runtime: ReplRuntime;
  agent: Pick<Agent, "clear" | "setSession" | "setSessionId">;
}): Promise<void> {
  let next: SessionWriter | undefined;
  if (opts.runtime.session && !opts.runtime.noSession) {
    next = await opts.runtime.store.create(
      { cwd: opts.runtime.cwd, provider: opts.runtime.provider, model: opts.runtime.model },
      opts.runtime.secrets,
    );
  }
  opts.agent.clear();
  if (next) {
    opts.runtime.session = next;
    opts.agent.setSession(next);
    opts.agent.setSessionId(providerSessionId(next.id));
  } else {
    opts.runtime.session = undefined;
    opts.agent.setSession(undefined);
    opts.agent.setSessionId(ephemeralProviderSessionId());
  }
}

export interface ReplCommandContext {
  agent: Pick<
    Agent,
    "messages" | "getMode" | "setMode" | "getChanges" | "estimateContextTokens" | "compact" | "undo"
  > &
    Partial<Pick<Agent, "redo" | "getUndoCount" | "getRedoCount" | "getFallback">>;
  runtime: ReplRuntime;
  style: Style;
  errorStyle?: Style;
  out: (data: string) => void;
  err: (data: string) => void;
  clearConversation: () => Promise<void> | void;
  signal?: AbortSignal;
  customCommands?: readonly CustomCommand[];
}

export type ReplCommandResult = "handled" | "exit" | "not-command";

/** Handles slash commands for the plain scrollback fallback. */
export async function handleReplCommand(
  input: string,
  ctx: ReplCommandContext,
): Promise<ReplCommandResult> {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return "not-command";
  const space = trimmed.search(/\s/);
  const command = space < 0 ? trimmed : trimmed.slice(0, space);
  const arg = space < 0 ? "" : trimmed.slice(space + 1).trim();
  const { agent, runtime, style, out, err } = ctx;
  const errorStyle = ctx.errorStyle ?? style;
  const reportError = (message: string) => err(formatError(message, errorStyle) + "\n");
  const clean = (value: string) =>
    sanitizeTerminalText(value)
      .replace(/[\r\n\t]+/g, " ")
      .trim();

  switch (command) {
    case "/exit":
    case "/quit":
      return "exit";
    case "/help":
      out(formatReplHelp(style, ctx.customCommands ?? []));
      return "handled";
    case "/clear":
      try {
        await ctx.clearConversation();
        out(style.muted("conversation cleared") + "\n");
      } catch (error) {
        reportError(errorMessage(error));
      }
      return "handled";
    case "/mode": {
      const value = arg.toLowerCase();
      if (!value) {
        out(style.muted(`mode: ${agent.getMode()} (use /mode auto|plan|ask)`) + "\n");
        return "handled";
      }
      if (value !== "auto" && value !== "plan" && value !== "ask") {
        reportError("usage: /mode [auto|plan|ask]");
        return "handled";
      }
      agent.setMode(value as Mode);
      const readOnly = runtime.brain
        ? "read, grep, glob and brain_search"
        : "read, grep and glob";
      out(
        style.muted(
          value === "plan"
            ? `mode set to plan (read-only: ${readOnly})`
            : value === "ask"
              ? "mode set to ask (read, grep and glob run directly; write, edit and bash ask for approval)"
              : "mode set to auto (read, write, edit, bash, grep and glob)",
        ) + "\n",
      );
      return "handled";
    }
    case "/fallback": {
      if (!arg) {
        const current = agent.getFallback?.();
        out(
          style.muted(
            current
              ? `fallback: ${clean(current.name)}/${clean(current.model)} (use /fallback off to disable)`
              : "fallback: off (use /fallback <provider[/model]> to set)",
          ) + "\n",
        );
        return "handled";
      }
      if (!runtime.setFallback) {
        reportError("fallback is not available");
        return "handled";
      }
      try {
        const result = runtime.setFallback(arg);
        out(
          result
            ? `fallback set to ${clean(result.name)}/${clean(result.model)}\n`
            : "fallback disabled for this run\n",
        );
      } catch (error) {
        reportError(`fallback failed: ${errorMessage(error)}`);
      }
      return "handled";
    }
    case "/status": {
      const session = runtime.noSession
        ? "disabled (--no-session)"
        : (runtime.session?.id ?? "none");
      const changes = agent.getChanges();
      const limit = runtime.getContextLimit?.(runtime.provider, runtime.model);
      const lines = [
        `mode: ${agent.getMode()} (use /mode auto|plan|ask)`,
        `model: ${clean(runtime.provider)}/${clean(runtime.model)}`,
        `cwd: ${clean(runtime.cwd)}`,
        `session: ${clean(session)}`,
        `messages: ${agent.messages.length}`,
        `context: ${formatContextUsage(agent.estimateContextTokens(), limit)}`,
        `effort: ${runtime.effort ?? "off (provider default)"}`,
        `changed files: ${changes.length}`,
      ];
      if (agent.getUndoCount && agent.getRedoCount) {
        lines.push(
          `checkpoints: ${agent.getUndoCount()} undo | ${agent.getRedoCount()} redo (write/edit only; bash not tracked)`,
        );
      }
      const fallback = agent.getFallback?.();
      if (fallback) lines.push(`fallback: ${clean(fallback.name)}/${clean(fallback.model)}`);
      out(lines.join("\n") + "\n");
      return "handled";
    }
    case "/diff": {
      const changes = agent.getChanges();
      out(
        changes.length > 0
          ? changes
              .map((change) => `${clean(change.path)}  +${change.added} -${change.removed}`)
              .join("\n") + "\n"
          : "No files changed in this session yet.\n",
      );
      return "handled";
    }
    case "/export": {
      try {
        const result = await exportTranscript({
          cwd: runtime.cwd,
          messages: agent.messages,
          secrets: runtime.secrets,
          ...(arg ? { target: arg } : {}),
          ...(runtime.session?.id ? { sessionId: runtime.session.id } : {}),
          provider: runtime.provider,
          model: runtime.model,
          allowSensitive: runtime.allowSensitive,
        });
        out(
          `exported ${plural(result.messages, "message")} to ${clean(result.path)} (${result.bytes} bytes)\n`,
        );
      } catch (error) {
        reportError(`export failed: ${errorMessage(error)}`);
      }
      return "handled";
    }
    case "/undo": {
      let count = 1;
      if (arg) {
        if (!/^\d+$/.test(arg) || Number(arg) < 1 || Number(arg) > 50) {
          reportError("usage: /undo [count 1..50]");
          return "handled";
        }
        count = Number(arg);
      }
      try {
        const result = await agent.undo(count, ctx.signal);
        out(
          `restored ${plural(result.restored.length, "file")}: ${result.restored.map(clean).join(", ")}\n`,
        );
        out(
          `${result.remaining} undoable change${result.remaining === 1 ? "" : "s"} left in this session\n`,
        );
        const redoCount = agent.getRedoCount?.() ?? 0;
        if (redoCount > 0) {
          out(
            `${redoCount} redoable change${redoCount === 1 ? "" : "s"} available with /redo\n`,
          );
        }
      } catch (error) {
        reportError(`undo failed: ${errorMessage(error)}`);
      }
      return "handled";
    }
    case "/redo": {
      if (!agent.redo) {
        reportError("redo is not available");
        return "handled";
      }
      let count = 1;
      if (arg) {
        if (!/^\d+$/.test(arg) || Number(arg) < 1 || Number(arg) > 50) {
          reportError("usage: /redo [count 1..50]");
          return "handled";
        }
        count = Number(arg);
      }
      try {
        const result = await agent.redo(count, ctx.signal);
        out(
          `redid ${plural(result.restored.length, "file")}: ${result.restored.map(clean).join(", ")}\n`,
        );
        out(
          `${result.remaining} redoable change${result.remaining === 1 ? "" : "s"} left in this session\n`,
        );
      } catch (error) {
        reportError(`redo failed: ${errorMessage(error)}`);
      }
      return "handled";
    }
    case "/update": {
      const parts = arg.split(/\s+/).filter(Boolean);
      if (parts.length === 0) {
        if (!runtime.update) {
          reportError("updating is not available");
          return "handled";
        }
        try {
          const result = await runtime.update({
            ...(ctx.signal ? { signal: ctx.signal } : {}),
            onProgress: (message) => out(style.muted(clean(message)) + "\n"),
          });
          for (const line of updateResultLines(result)) out(clean(line) + "\n");
        } catch (error) {
          reportError(`update failed: ${errorMessage(error)}`);
        }
        return "handled";
      }
      if (parts[0]?.toLowerCase() !== "auto" || parts.length > 2) {
        reportError("usage: /update [auto on|off]");
        return "handled";
      }
      if (parts.length === 1) {
        const saved = runtime.getAutoUpdate?.() ?? false;
        const override = runtime.autoUpdateEnvOverride?.();
        const suffix =
          override !== undefined
            ? ` · overridden by KERN_AUTO_UPDATE=${override ? "1" : "0"} this run`
            : "";
        out(
          style.muted(
            `auto-update: ${saved ? "on" : "off"} (saved in config.json${suffix}; use /update auto on|off)`,
          ) + "\n",
        );
        return "handled";
      }
      const value = parts[1]!.toLowerCase();
      if (!["on", "off", "true", "false", "1", "0", "yes", "no"].includes(value)) {
        reportError("usage: /update [auto on|off]");
        return "handled";
      }
      if (!runtime.setAutoUpdate) {
        reportError("auto-update setting is not available");
        return "handled";
      }
      const enabled = ["on", "true", "1", "yes"].includes(value);
      try {
        runtime.setAutoUpdate(enabled);
        const override = runtime.autoUpdateEnvOverride?.();
        const suffix =
          override !== undefined && override !== enabled
            ? ` · KERN_AUTO_UPDATE=${override ? "1" : "0"} overrides this run`
            : "";
        out(
          style.muted(`auto-update ${enabled ? "on" : "off"} (saved in config.json)${suffix}`) + "\n",
        );
      } catch (error) {
        reportError(`could not save auto-update: ${errorMessage(error)}`);
      }
      return "handled";
    }
    case "/brain": {
      if (!runtime.brain) {
        out(style.muted("Second Brain is disabled — start kern with --brain or KERN_BRAIN=1") + "\n");
        return "handled";
      }
      try {
        let lines: string[];
        if (!arg || arg === "status") {
          const health = await runtime.brain.health(ctx.signal);
          lines = [
            `Second Brain enabled · ${runtime.brain.config.url} · reachable${health.version ? ` · v${health.version}` : ""}`,
            "use /brain <query> to search or /brain recent to list sessions",
          ];
        } else if (arg === "recent") {
          lines = formatBrainRecentLines(
            runtime.brain.config.url,
            await runtime.brain.recent(8, ctx.signal),
          );
        } else {
          lines = formatBrainSearchLines(
            runtime.brain.config.url,
            await runtime.brain.search(arg, 5, ctx.signal),
          );
        }
        out(lines.map((line) => sanitizeTerminalText(line)).join("\n") + "\n");
      } catch (error) {
        reportError(errorMessage(error));
      }
      return "handled";
    }
    case "/compact": {
      try {
        const result = await agent.compact(ctx.signal);
        out(
          `compacted ${plural(result.summarized, "older message")} (kept ${plural(result.kept, "message")}) | ~${result.before} -> ~${result.after} tokens\n`,
        );
      } catch (error) {
        reportError(`compact failed: ${errorMessage(error)}`);
      }
      return "handled";
    }
    default:
      return "not-command";
  }
}

export type ReplSigintAction = "abort" | "close" | "hint";

/** Decides what a plain-REPL SIGINT does: abort busy work or double-press exit. */
export function replSigintAction(opts: {
  busy: boolean;
  now: number;
  lastSigint: number;
  abort: () => void;
  doublePressMs?: number;
}): { action: ReplSigintAction; lastSigint: number } {
  if (opts.busy) {
    opts.abort();
    return { action: "abort", lastSigint: 0 };
  }
  if (opts.now - opts.lastSigint <= (opts.doublePressMs ?? 1500)) {
    return { action: "close", lastSigint: 0 };
  }
  return { action: "hint", lastSigint: opts.now };
}

export type ReplApprovalChoice = "approve" | "all" | "deny";

/** Parses a plain-REPL ask-mode approval answer (default deny). */
export function parseReplApprovalChoice(answer: string): ReplApprovalChoice {
  const choice = answer.trim().toLowerCase();
  if (choice === "y" || choice === "yes") return "approve";
  if (choice === "a" || choice === "all") return "all";
  return "deny";
}

export async function runRepl(opts: ReplOptions): Promise<number> {
  const errorStyle = opts.errorStyle ?? opts.style;
  const customCommands = await loadCustomCommands(
    opts.runtime.cwd,
    opts.runtime.store.root,
  ).catch(() => []);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    historySize: 200,
    removeHistoryDuplicates: true,
  });

  let busy = false;
  let controller: AbortController | undefined;
  let closed = false;
  let lastSigint = 0;
  const queuedLines: string[] = [];
  let lineWaiter: ((line: string | null) => void) | undefined;

  const waitNextLine = (signal?: AbortSignal): Promise<string | null> => {
    if (signal?.aborted) return Promise.reject(new Error("approval interrupted"));
    if (queuedLines.length > 0) return Promise.resolve(queuedLines.shift()!);
    if (closed) return Promise.resolve(null);
    return new Promise<string | null>((resolve, reject) => {
      const onAbort = () => {
        if (lineWaiter === waiter) lineWaiter = undefined;
        signal?.removeEventListener("abort", onAbort);
        reject(new Error("approval interrupted"));
      };
      const waiter = (line: string | null) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(line);
      };
      lineWaiter = waiter;
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  };

  rl.on("line", (line) => {
    const waiter = lineWaiter;
    if (waiter) {
      lineWaiter = undefined;
      waiter(line);
    } else {
      queuedLines.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    const waiter = lineWaiter;
    lineWaiter = undefined;
    waiter?.(null);
  });
  rl.on("SIGINT", () => {
    const result = replSigintAction({
      busy,
      now: Date.now(),
      lastSigint,
      abort: () => controller?.abort(),
    });
    lastSigint = result.lastSigint;
    if (result.action === "abort") {
      process.stdout.write("\n");
      return;
    }
    if (result.action === "close") {
      process.stdout.write("\n");
      rl.close();
      return;
    }
    process.stdout.write("\n" + opts.style.muted("Press Ctrl-C again to exit, or type /exit.") + "\n");
    prompt();
  });

  // Keep retry/rate-limit waits visible in the plain scrollback fallback.
  opts.agent.setOnRetry((info) => {
    process.stdout.write(opts.style.warn(formatRetryNotice(info)) + "\n");
  });

  let allowAllThisTurn = false;
  const askApproval = async (
    request: ToolApprovalRequest,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (allowAllThisTurn) return true;
    const rawDetail =
      request.name === "bash" && typeof request.args.command === "string"
        ? sanitizeTerminalText(request.args.command).replace(/\s+/g, " ").trim()
        : sanitizeTerminalText(request.target);
    const detail = rawDetail.length > 160 ? `${rawDetail.slice(0, 160)}...` : rawDetail;
    process.stdout.write(
      opts.style.warn(
        `allow ${sanitizeTerminalText(request.name)}: ${detail}? [y] yes | [a] all this turn | [N] no `,
      ),
    );
    const answer = await waitNextLine(signal);
    if (answer === null) return false;
    const choice = parseReplApprovalChoice(answer);
    if (choice === "approve") return true;
    if (choice === "all") {
      allowAllThisTurn = true;
      return true;
    }
    return false;
  };
  opts.agent.setToolApprover(askApproval);

  process.stdout.write(opts.banner + "\n");
  for (const note of opts.notes ?? []) process.stdout.write(opts.style.muted(note) + "\n");
  process.stdout.write(formatReplHint(opts.style) + "\n");

  const prompt = (continuation = false) => {
    if (closed) return;
    rl.setPrompt(formatPrompt(opts.style, continuation));
    rl.prompt();
  };

  let collecting: string[] = [];
  prompt();
  for (;;) {
    const line = await waitNextLine();
    if (line === null) break;
    if (line.endsWith("\\") && !line.endsWith("\\\\")) {
      collecting.push(line.slice(0, -1));
      prompt(true);
      continue;
    }
    let input = line;
    if (collecting.length > 0) {
      input = [...collecting, line].join("\n");
      collecting = [];
    }
    const trimmed = input.trim();
    if (!trimmed) {
      prompt();
      continue;
    }
    lastSigint = 0;
    const custom =
      trimmed.startsWith("/") ? resolveCustomCommand(trimmed, customCommands) : undefined;
    if (custom && !custom.prompt) {
      process.stderr.write(
        formatError(`/${custom.command.name} expanded to an empty prompt`, errorStyle) + "\n",
      );
      prompt();
      continue;
    }
    if (trimmed.startsWith("/") && !custom) {
      busy = true;
      controller = new AbortController();
      let result: ReplCommandResult;
      try {
        result = await handleReplCommand(trimmed, {
          agent: opts.agent,
          runtime: opts.runtime,
          style: opts.style,
          errorStyle,
          out: (data) => process.stdout.write(data),
          err: (data) => process.stderr.write(data),
          clearConversation: () => clearReplConversation({ runtime: opts.runtime, agent: opts.agent }),
          signal: controller.signal,
          customCommands,
        });
      } finally {
        busy = false;
        controller = undefined;
      }
      if (result === "exit") {
        rl.close();
        break;
      }
      if (result === "not-command") {
        const command = sanitizeTerminalText(trimmed.split(/\s/)[0] ?? trimmed);
        process.stdout.write(`${opts.style.warn("unknown command:")} ${command} (try /help)\n`);
      }
      prompt();
      continue;
    }

    const promptInput = custom ? custom.prompt : input;
    allowAllThisTurn = false;
    busy = true;
    controller = new AbortController();
    const renderer = new StreamRenderer(opts.style, (s) => process.stdout.write(s));
    try {
      for await (const event of opts.agent.run(promptInput, controller.signal)) {
        if (event.type === "text") {
          renderer.push(event.text);
        } else if (event.type === "fallback") {
          renderer.finish();
          process.stdout.write(
            opts.style.warn(
              `fallback -> ${sanitizeTerminalText(event.name)}/${sanitizeTerminalText(event.model)} (${formatFallbackReason(event.reason)})`,
            ) + "\n",
          );
        } else if (event.type === "tool") {
          renderer.finish();
          process.stdout.write(formatToolLine(event.display, opts.style) + "\n");
        } else if (event.type === "turn_end") {
          renderer.finish();
          process.stdout.write(formatReceipt(event, opts.style) + "\n");
        } else if (event.type === "error") {
          renderer.finish();
          process.stderr.write(formatError(event.message, errorStyle) + "\n");
        }
      }
    } catch (error) {
      renderer.finish();
      process.stderr.write(formatError(errorMessage(error), errorStyle) + "\n");
    }
    busy = false;
    controller = undefined;
    prompt();
  }
  opts.agent.setToolApprover(undefined);
  return 0;
}
