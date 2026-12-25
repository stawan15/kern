import fs from "node:fs/promises";
import path from "node:path";
import { errorMessage } from "../util/format.ts";
import { resolveWorkspacePath } from "../util/paths.ts";
import { describeTool, describeToolTarget, executeTool, TOOL_SCHEMAS } from "../tools/index.ts";
import type { ToolDisplay } from "../tools/index.ts";
import type { ToolResult } from "../tools/types.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { SessionWriter } from "../session.ts";
import type { AssistantMessage, Effort, Message, Mode, Provider, RetryInfo, ToolCall, ToolMessage, Usage } from "../types.ts";

export interface AgentChange {
  path: string;
  added: number;
  removed: number;
  tool: "write" | "edit";
}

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
  allowSensitive?: boolean;
  bashSandbox?: boolean;
  effort?: Effort;
  onRetry?: (info: RetryInfo) => void;
}

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "tool_start"; name: string; target: string }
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
  private mode: Mode;
  private model: string;
  private effort?: Effort;
  private systemPrompt: string;
  private allowSensitive: boolean;
  private bashSandbox: boolean;
  private onRetry?: (info: RetryInfo) => void;
  private readonly maxSteps: number;
  private readonly changes = new Map<string, AgentChange>();

  constructor(private readonly opts: AgentOptions) {
    this.messages = [...(opts.messages ?? [])];
    this.session = opts.session;
    this.sessionId = opts.sessionId;
    this.mode = opts.mode;
    this.model = opts.model;
    this.effort = opts.effort;
    this.allowSensitive = opts.allowSensitive ?? false;
    this.bashSandbox = opts.bashSandbox ?? false;
    this.onRetry = opts.onRetry;
    this.maxSteps = opts.maxSteps ?? 40;
    this.systemPrompt = buildSystemPrompt({
      cwd: opts.cwd,
      mode: this.mode,
      ...(opts.projectInstructions ? { projectInstructions: opts.projectInstructions } : {}),
    });
  }

  setSession(session?: SessionWriter): void {
    this.session = session;
  }

  setSessionId(sessionId?: string): void {
    this.sessionId = sessionId;
  }

  setMode(mode: Mode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.systemPrompt = buildSystemPrompt({
      cwd: this.opts.cwd,
      mode,
      ...(this.opts.projectInstructions ? { projectInstructions: this.opts.projectInstructions } : {}),
    });
  }

  setModel(model: string): void {
    const trimmed = model.trim();
    if (trimmed) this.model = trimmed;
  }

  setEffort(effort?: Effort): void {
    this.effort = effort;
  }

  getEffort(): Effort | undefined {
    return this.effort;
  }

  setProvider(provider: Provider): void {
    this.opts.provider = provider;
  }

  setOnRetry(onRetry?: (info: RetryInfo) => void): void {
    this.onRetry = onRetry;
  }

  setAllowSensitive(allow: boolean): void {
    this.allowSensitive = allow;
  }

  setBashSandbox(enabled: boolean): void {
    this.bashSandbox = enabled;
  }

  getMode(): Mode {
    return this.mode;
  }

  getModel(): string {
    return this.model;
  }

  getBashSandbox(): boolean {
    return this.bashSandbox;
  }

  getChanges(): AgentChange[] {
    return [...this.changes.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  clear(): void {
    this.messages.length = 0;
    this.changes.clear();
  }

  private async recordChange(name: string, args: Record<string, unknown>, result: ToolResult): Promise<void> {
    if (result.isError || (name !== "write" && name !== "edit") || typeof args.path !== "string") return;
    try {
      const full = await resolveWorkspacePath(this.opts.cwd, args.path);
      const root = await fs.realpath(this.opts.cwd);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (!rel || rel.startsWith("..")) return;
      const added =
        typeof result.meta?.added === "number" ? result.meta.added : Number(result.meta?.lines ?? 0);
      const removed = typeof result.meta?.removed === "number" ? result.meta.removed : 0;
      const prev = this.changes.get(rel);
      if (name === "write" || !prev) {
        this.changes.set(rel, { path: rel, added, removed, tool: name });
      } else {
        this.changes.set(rel, {
          path: rel,
          added: prev.added + added,
          removed: prev.removed + removed,
          tool: "edit",
        });
      }
    } catch {
      // Change tracking is best-effort and must never fail a tool call.
    }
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
          model: this.model,
          system: this.systemPrompt,
          messages: this.messages,
          tools: TOOL_SCHEMAS,
          ...(this.effort ? { effort: this.effort } : {}),
          ...(this.sessionId ? { sessionId: this.sessionId } : {}),
          ...(this.onRetry ? { onRetry: this.onRetry } : {}),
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
        let result: ToolResult | undefined;
        try {
          args = parseToolArguments(call.arguments);
        } catch (error) {
          result = { content: errorMessage(error), isError: true };
        }
        if (!result) {
          yield { type: "tool_start", name: call.name, target: describeToolTarget(call.name, args) };
          try {
            result = await executeTool(call.name, args, {
              cwd: this.opts.cwd,
              mode: this.mode,
              allowSensitive: this.allowSensitive,
              sandbox: this.bashSandbox,
              ...(this.opts.secrets ? { secrets: this.opts.secrets } : {}),
              ...(signal ? { signal } : {}),
            });
          } catch (error) {
            result = { content: errorMessage(error), isError: true };
          }
        }
        const durationMs = Date.now() - toolStarted;
        toolCount++;
        await this.recordChange(call.name, args, result);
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
