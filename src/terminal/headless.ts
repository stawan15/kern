import type { Agent } from "../agent/loop.ts";
import type { ToolDisplay } from "../tools/index.ts";
import type { RetryInfo, Usage } from "../types.ts";
import { errorMessage, formatRetryNotice, sanitizeTerminalText } from "../util/format.ts";
import type { Style } from "./style.ts";
import { formatError, formatToolLine } from "./transcript.ts";
import { formatFallbackReason } from "../fallback.ts";

export interface HeadlessOptions {
  agent: Agent;
  prompt: string;
  toolStyle: Style;
  out: { write(s: string): unknown };
  err: { write(s: string): unknown };
  signal?: AbortSignal;
  /** Print one JSON result object to stdout instead of plain answer text. */
  json?: boolean;
}

export interface HeadlessResult {
  ok: boolean;
  exitCode: number;
  text: string;
  usage: Usage;
  durationMs: number;
  steps: number;
  tools: number;
  toolEvents: ToolDisplay[];
  errors: string[];
  retries: RetryInfo[];
}

/**
 * Non-interactive mode: only the final answer goes to stdout so it can be
 * piped; tool activity and errors go to stderr. Intermediate assistant text
 * before tool calls is not written to stdout. With `json: true`, one
 * machine-readable result object is written to stdout instead.
 */
export async function runHeadless(opts: HeadlessOptions): Promise<number> {
  const json = opts.json === true;
  const started = Date.now();
  let failed = false;
  let sawTurnEnd = false;
  let text = "";
  let usage: Usage = {};
  let durationMs = 0;
  let steps = 0;
  let tools = 0;
  const toolEvents: ToolDisplay[] = [];
  const errors: string[] = [];
  const retries: RetryInfo[] = [];

  opts.agent.setOnRetry((info) => {
    retries.push({
      ...info,
      reason: sanitizeTerminalText(info.reason).replace(/\s+/g, " ").trim(),
    });
    if (!json) opts.err.write(formatRetryNotice(info) + "\n");
  });

  try {
    for await (const event of opts.agent.run(opts.prompt, opts.signal)) {
      if (event.type === "tool") {
        toolEvents.push(event.display);
        if (!json) opts.err.write(formatToolLine(event.display, opts.toolStyle) + "\n");
      } else if (event.type === "fallback") {
        if (!json) {
          opts.err.write(
            `fallback -> ${sanitizeTerminalText(event.name)}/${sanitizeTerminalText(event.model)} (${formatFallbackReason(event.reason)})\n`,
          );
        }
      } else if (event.type === "error") {
        failed = true;
        const message = sanitizeTerminalText(event.message);
        errors.push(message);
        if (!json) opts.err.write(formatError(event.message, opts.toolStyle) + "\n");
      } else if (event.type === "turn_end") {
        sawTurnEnd = true;
        text = event.text;
        usage = event.usage;
        durationMs = event.durationMs;
        steps = event.steps;
        tools = event.tools;
        if (!json && event.text) {
          const clean = sanitizeTerminalText(event.text);
          opts.out.write(clean.endsWith("\n") ? clean : clean + "\n");
        }
        break;
      }
    }
  } catch (error) {
    failed = true;
    const raw = errorMessage(error);
    errors.push(sanitizeTerminalText(raw));
    if (!json) opts.err.write(formatError(raw, opts.toolStyle) + "\n");
  }

  const exitCode = failed ? 1 : 0;
  if (json) {
    const result: HeadlessResult = {
      ok: exitCode === 0,
      exitCode,
      text,
      usage,
      durationMs: sawTurnEnd ? durationMs : Date.now() - started,
      steps,
      tools: sawTurnEnd ? tools : toolEvents.length,
      toolEvents,
      errors,
      retries,
    };
    opts.out.write(`${JSON.stringify(result)}\n`);
  }
  return exitCode;
}
