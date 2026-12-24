import type { Agent } from "../agent/loop.ts";
import { formatRetryNotice, sanitizeTerminalText } from "../util/format.ts";
import type { Style } from "./style.ts";
import { formatError, formatToolLine } from "./transcript.ts";

export interface HeadlessOptions {
  agent: Agent;
  prompt: string;
  toolStyle: Style;
  out: { write(s: string): unknown };
  err: { write(s: string): unknown };
  signal?: AbortSignal;
}

/**
 * Non-interactive mode: only the final answer goes to stdout so it can be
 * piped; tool activity and errors go to stderr. Intermediate assistant text
 * before tool calls is not written to stdout.
 */
export async function runHeadless(opts: HeadlessOptions): Promise<number> {
  let failed = false;
  opts.agent.setOnRetry((info) => {
    opts.err.write(formatRetryNotice(info) + "\n");
  });

  for await (const event of opts.agent.run(opts.prompt, opts.signal)) {
    if (event.type === "tool") {
      opts.err.write(formatToolLine(event.display, opts.toolStyle) + "\n");
    } else if (event.type === "error") {
      failed = true;
      opts.err.write(formatError(event.message, opts.toolStyle) + "\n");
    } else if (event.type === "turn_end") {
      if (event.text) {
        const text = sanitizeTerminalText(event.text);
        opts.out.write(text.endsWith("\n") ? text : text + "\n");
      }
      return failed ? 1 : 0;
    }
  }
  return failed ? 1 : 0;
}
