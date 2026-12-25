import readline from "node:readline";
import type { Agent } from "../agent/loop.ts";
import type { ModelFetchRequest, ModelListResult } from "../models.ts";
import type { CustomProviderDef, ProviderChoice } from "../providers/index.ts";
import { ephemeralProviderSessionId, providerSessionId, type SessionStore, type SessionWriter } from "../session.ts";
import { errorMessage, formatRetryNotice, sanitizeTerminalText } from "../util/format.ts";
import type { Effort } from "../types.ts";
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
    opts.agent.setSessionId(ephemeralProviderSessionId());
  }
}

export async function runRepl(opts: ReplOptions): Promise<number> {
  const errorStyle = opts.errorStyle ?? opts.style;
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
  rl.on("close", () => {
    closed = true;
  });
  rl.on("SIGINT", () => {
    if (busy) {
      lastSigint = 0;
      controller?.abort();
      process.stdout.write("\n");
      return;
    }
    const now = Date.now();
    if (now - lastSigint <= 1500) {
      process.stdout.write("\n");
      rl.close();
      return;
    }
    lastSigint = now;
    process.stdout.write("\n" + opts.style.muted("Press Ctrl-C again to exit, or type /exit.") + "\n");
    prompt();
  });

  // Keep retry/rate-limit waits visible in the plain scrollback fallback.
  opts.agent.setOnRetry((info) => {
    process.stdout.write(opts.style.warn(formatRetryNotice(info)) + "\n");
  });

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
  for await (const rawLine of rl) {
    const line = rawLine;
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
    if (trimmed === "/exit" || trimmed === "/quit") {
      rl.close();
      break;
    }
    if (trimmed === "/help") {
      process.stdout.write(formatReplHelp(opts.style));
      prompt();
      continue;
    }
    if (trimmed === "/clear") {
      try {
        await clearReplConversation({ runtime: opts.runtime, agent: opts.agent });
        process.stdout.write(opts.style.muted("conversation cleared") + "\n");
      } catch (error) {
        process.stderr.write(formatError(errorMessage(error), errorStyle) + "\n");
      }
      prompt();
      continue;
    }
    if (trimmed.startsWith("/")) {
      const command = sanitizeTerminalText(trimmed.split(/\s/)[0] ?? trimmed);
      process.stdout.write(`${opts.style.warn("unknown command:")} ${command} (try /help)\n`);
      prompt();
      continue;
    }

    busy = true;
    controller = new AbortController();
    const renderer = new StreamRenderer(opts.style, (s) => process.stdout.write(s));
    try {
      for await (const event of opts.agent.run(input, controller.signal)) {
        if (event.type === "text") {
          renderer.push(event.text);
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
  return 0;
}
