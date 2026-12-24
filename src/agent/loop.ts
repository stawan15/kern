import { errorMessage } from "../util/format.ts";
import { describeTool, executeTool, TOOL_SCHEMAS } from "../tools/index.ts";
import type { ToolDisplay } from "../tools/index.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { SessionWriter } from "../session.ts";
import type { AssistantMessage, Message, Mode, Provider, ToolCall, ToolMessage, Usage } from "../types.ts";

export interface AgentOptions {
  provider: Provider;
  model: string;
  cwd: string;
  mode: Mode;
  maxSteps?: number;
  messages?: Message[];
  projectInstructions?: string;
  session?: SessionWriter;
  sessionId?: string;
  secrets?: string[];
}

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "tool"; display: ToolDisplay }
  | {
      type: "turn_end";
      durationMs: number;
      tools: number;
      usage: Usage;
      steps: number;
      text: string;
    }
  | { type: "error"; message: string };

function mergeUsage(target: Usage, next: Usage): void {
  if (next.inputTokens !== undefined) target.inputTokens = (target.inputTokens ?? 0) + next.inputTokens;
  if (next.outputTokens !== undefined) target.outputTokens = (target.outputTokens ?? 0) + next.outputTokens;
  if (next.cacheReadTokens !== undefined) target.cacheReadTokens = (target.cacheReadTokens ?? 0) + next.cacheReadTokens;
}

function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("tool arguments must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export class Agent {
  readonly messages: Message[];
  private session?: SessionWriter;
  private sessionId?: string;
  private readonly systemPrompt: string;
  private readonly maxSteps: number;

  constructor(private readonly opts: AgentOptions) {
    this.messages = [...(opts.messages ?? [])];
    this.session = opts.session;
    this.sessionId = opts.sessionId;
    this.maxSteps = opts.maxSteps ?? 40;
    this.systemPrompt = buildSystemPrompt({
      cwd: opts.cwd,
      mode: opts.mode,
      ...(opts.projectInstructions ? { projectInstructions: opts.projectInstructions } : {}),
    });
  }

  setSession(session?: SessionWriter): void {
    this.session = session;
  }

  setSessionId(sessionId?: string): void {
    this.sessionId = sessionId;
  }

  clear(): void {
    this.messages.length = 0;
  }

  private async persist(message: Message): Promise<void> {
    if (this.session) await this.session.append(message);
  }

  private async persistSkipped(calls: ToolCall[]): Promise<void> {
    for (const call of calls) {
      const toolMessage: ToolMessage = {
        role: "tool",
        toolCallId: call.id,
        toolName: call.name,
        content: "Interrupted before execution.",
        isError: true,
      };
      this.messages.push(toolMessage);
      await this.persist(toolMessage);
    }
  }

  async *run(userText: string, signal?: AbortSignal): AsyncGenerator<AgentEvent, void> {
    if (signal?.aborted) {
      yield { type: "error", message: "interrupted" };
      return;
    }

    const started = Date.now();
    const usage: Usage = {};
    let toolCount = 0;
    let steps = 0;

    const user: Message = { role: "user", content: userText };
    this.messages.push(user);
    await this.persist(user);

    while (steps < this.maxSteps) {
      if (signal?.aborted) {
        yield { type: "error", message: "interrupted" };
        return;
      }
      steps++;
      let stepText = "";
      const calls: ToolCall[] = [];

      try {
        const events = this.opts.provider.stream({
          model: this.opts.model,
          system: this.systemPrompt,
          messages: this.messages,
          tools: TOOL_SCHEMAS,
          ...(this.sessionId ? { sessionId: this.sessionId } : {}),
          ...(signal ? { signal } : {}),
        });
        for await (const event of events) {
          if (event.type === "text") {
            stepText += event.text;
            yield { type: "text", text: event.text };
          } else if (event.type === "tool_call") {
            calls.push(event.call);
          } else if (event.type === "usage") {
            mergeUsage(usage, event.usage);
          }
        }
      } catch (error) {
        const message = signal?.aborted ? "interrupted" : errorMessage(error);
        yield { type: "error", message };
        return;
      }

      if (signal?.aborted) {
        yield { type: "error", message: "interrupted" };
        return;
      }

      if (stepText.trim().length === 0 && calls.length === 0) {
        yield { type: "error", message: "provider returned no content" };
        return;
      }

      if (stepText.length > 0 || calls.length > 0) {
        const assistant: AssistantMessage = {
          role: "assistant",
          content: stepText,
          ...(calls.length > 0 ? { toolCalls: calls } : {}),
        };
        this.messages.push(assistant);
        await this.persist(assistant);
      }

      if (calls.length === 0) {
        yield {
          type: "turn_end",
          durationMs: Date.now() - started,
          tools: toolCount,
          usage,
          steps,
          text: stepText,
        };
        return;
      }

      for (let index = 0; index < calls.length; index++) {
        const call = calls[index];
        if (!call) continue;
        if (signal?.aborted) {
          await this.persistSkipped(calls.slice(index));
          yield { type: "error", message: "interrupted" };
          return;
        }
        const toolStarted = Date.now();
        let args: Record<string, unknown> = {};
        let result;
        try {
          args = parseToolArguments(call.arguments);
          result = await executeTool(call.name, args, {
            cwd: this.opts.cwd,
            mode: this.opts.mode,
            ...(this.opts.secrets ? { secrets: this.opts.secrets } : {}),
            ...(signal ? { signal } : {}),
          });
        } catch (error) {
          result = { content: errorMessage(error), isError: true };
        }
        const durationMs = Date.now() - toolStarted;
        toolCount++;
        const toolMessage: ToolMessage = {
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          content: result.content,
          ...(result.isError ? { isError: true } : {}),
        };
        this.messages.push(toolMessage);
        await this.persist(toolMessage);
        yield { type: "tool", display: describeTool(call.name, args, result, durationMs) };

        if (signal?.aborted) {
          if (index + 1 < calls.length) await this.persistSkipped(calls.slice(index + 1));
          yield { type: "error", message: "interrupted" };
          return;
        }
      }
    }

    yield { type: "error", message: `stopped after ${this.maxSteps} steps without a final answer` };
  }
}
