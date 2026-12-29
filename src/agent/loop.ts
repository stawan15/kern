import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { errorMessage, sanitizeTerminalText } from "../util/format.ts";
import { estimateContextTokens as estimateContextTokensFor, hasCompactableHistory } from "../context.ts";
import { resolveWorkspacePath } from "../util/paths.ts";
import { isSensitivePath } from "../util/sensitive.ts";
import { BRAIN_TOOL_SCHEMA, describeTool, describeToolTarget, executeTool, TOOL_SCHEMAS } from "../tools/index.ts";
import type { BrainClient } from "../brain.ts";
import type { ToolDisplay } from "../tools/index.ts";
import type { AskUser } from "../tools/question.ts";
import type { ToolContext, ToolResult } from "../tools/types.ts";
import type { ToolDiff } from "../tools/diff.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { SessionWriter } from "../session.ts";
import type {
  AssistantMessage,
  Effort,
  Message,
  Mode,
  Provider,
  RetryInfo,
  ToolApprovalRequest,
  ToolApprover,
  ToolCall,
  ToolMessage,
  ToolSchema,
  Usage,
} from "../types.ts";

const READ_ONLY_TOOLS = new Set(["read", "grep", "glob", "brain_search"]);
const MUTATING_TOOLS = new Set(["write", "edit", "bash"]);
const MAX_PARALLEL_READ_TOOLS = 4;

export type ToolRunner = (
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<ToolResult>;

export interface AgentChange {
  path: string;
  added: number;
  removed: number;
  tool: "write" | "edit";
}

interface FileSnapshot {
  existed: boolean;
  content?: Buffer;
  mode?: number;
}

interface UndoEntry extends FileSnapshot {
  rel: string;
  /** Post-operation snapshot used by /redo (undefined when too large/unavailable). */
  after?: FileSnapshot;
  tool: "write" | "edit";
  previousChange?: AgentChange;
  nextChange?: AgentChange;
}

function applyFileSnapshot(full: string, state: FileSnapshot): void {
  if (state.existed) {
    fsSync.mkdirSync(path.dirname(full), { recursive: true });
    fsSync.writeFileSync(full, state.content ?? Buffer.alloc(0));
    if (state.mode !== undefined) {
      try {
        fsSync.chmodSync(full, state.mode);
      } catch {
        // Preserve the original content even if chmod is unavailable.
      }
    }
  } else {
    fsSync.rmSync(full, { force: true });
  }
}

export interface AgentOptions {
  provider: Provider;
  model: string;
  cwd: string;
  mode: Mode;
  maxSteps?: number;
  messages?: Message[];
  projectInstructions?: string;
  /** Shared instructions loaded from Omarchy's ~/.agents/AGENTS.md. */
  globalInstructions?: string;
  /** Whether the session runs on Omarchy Linux. */
  omarchy?: boolean;
  /** Omarchy shared skill names available under ~/.agents/skills. */
  omarchySkills?: string[];
  session?: SessionWriter;
  sessionId?: string;
  secrets?: string[];
  allowSensitive?: boolean;
  bashSandbox?: boolean;
  effort?: Effort;
  /** Asks the user structured questions; enables the question tool when provided. */
  askUser?: AskUser;
  onRetry?: (info: RetryInfo) => void;
  /** Optional tool executor override (defaults to the registered tools). */
  toolRunner?: ToolRunner;
  /** Opt-in Second Brain client: exposes the read-only brain_search tool. */
  brainClient?: BrainClient;
  /** Optional fallback provider/model tried when the primary fails before output. */
  fallback?: AgentFallback;
  /** Resolved primary provider name (for fallback target comparisons). */
  providerName?: string;
  /** Ask-mode approval callback for write/edit/bash. */
  approveTool?: ToolApprover;
}

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

async function readSnapshotFile(full: string): Promise<FileSnapshot | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(full, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    const cap = MAX_SNAPSHOT_BYTES + 1;
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(8192);
    let total = 0;
    for (;;) {
      const toRead = Math.min(buffer.length, cap - total);
      if (toRead <= 0) break;
      const { bytesRead } = await handle.read(buffer, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_SNAPSHOT_BYTES) return undefined;
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    return {
      existed: true,
      content: Buffer.concat(chunks, total),
      mode: stat.mode & 0o777,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { existed: false };
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export interface AgentFallback {
  name: string;
  model: string;
  provider: Provider;
}

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "fallback"; name: string; model: string; reason: string }
  | { type: "tool_start"; name: string; target: string }
  | { type: "tool"; display: ToolDisplay; diff?: ToolDiff }
  | {
      type: "turn_end";
      durationMs: number;
      tools: number;
      usage: Usage;
      steps: number;
      text: string;
    }
  | { type: "error"; message: string };

function isDiffLine(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const line = value as Record<string, unknown>;
  return (
    typeof line.no === "number" &&
    Number.isInteger(line.no) &&
    line.no >= 0 &&
    typeof line.text === "string" &&
    (line.kind === "context" || line.kind === "add" || line.kind === "del")
  );
}

function toolDiffFromResult(result: ToolResult): ToolDiff | undefined {
  const candidate = result.meta?.diff;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
  const diff = candidate as Record<string, unknown>;
  if (
    typeof diff.path !== "string" ||
    typeof diff.added !== "number" ||
    !Number.isFinite(diff.added) ||
    diff.added < 0 ||
    typeof diff.removed !== "number" ||
    !Number.isFinite(diff.removed) ||
    diff.removed < 0 ||
    typeof diff.truncated !== "boolean" ||
    !Array.isArray(diff.rows) ||
    diff.rows.length > 500
  ) {
    return undefined;
  }
  for (const row of diff.rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
    const entry = row as Record<string, unknown>;
    if (entry.gap !== undefined && typeof entry.gap !== "boolean") return undefined;
    if (entry.gap === true) continue;
    if (entry.left === undefined && entry.right === undefined) return undefined;
    if (!isDiffLine(entry.left) || !isDiffLine(entry.right)) return undefined;
  }
  return candidate as ToolDiff;
}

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
  private providerName: string;
  private effort?: Effort;
  private systemPrompt: string;
  private allowSensitive: boolean;
  private bashSandbox: boolean;
  private askUser?: AskUser;
  private onRetry?: (info: RetryInfo) => void;
  private readonly maxSteps: number;
  private readonly toolRunner: ToolRunner;
  private readonly changes = new Map<string, AgentChange>();
  private fallback?: AgentFallback;
  private approveTool?: ToolApprover;
  private readonly undoStack: UndoEntry[] = [];
  private readonly redoStack: UndoEntry[] = [];
  private undoInFlight = false;
  private undoEpoch = 0;

  constructor(private readonly opts: AgentOptions) {
    this.messages = [...(opts.messages ?? [])];
    this.session = opts.session;
    this.sessionId = opts.sessionId;
    this.mode = opts.mode;
    this.model = opts.model;
    this.providerName = opts.providerName ?? "";
    this.effort = opts.effort;
    this.allowSensitive = opts.allowSensitive ?? false;
    this.bashSandbox = opts.bashSandbox ?? false;
    this.askUser = opts.askUser;
    this.onRetry = opts.onRetry;
    this.fallback = opts.fallback;
    this.approveTool = opts.approveTool;
    this.maxSteps = opts.maxSteps ?? 100;
    this.toolRunner = opts.toolRunner ?? executeTool;
    this.systemPrompt = this.buildPrompt();
  }

  private buildPrompt(): string {
    return buildSystemPrompt({
      cwd: this.opts.cwd,
      mode: this.mode,
      interactiveQuestions: Boolean(this.askUser),
      brainEnabled: Boolean(this.opts.brainClient),
      ...(this.opts.projectInstructions ? { projectInstructions: this.opts.projectInstructions } : {}),
      ...(this.opts.globalInstructions ? { globalInstructions: this.opts.globalInstructions } : {}),
      ...(this.opts.omarchy ? { omarchy: true } : {}),
      ...(this.opts.omarchySkills ? { omarchySkills: this.opts.omarchySkills } : {}),
    });
  }

  private activeToolSchemas(): ToolSchema[] {
    const base = this.askUser
      ? TOOL_SCHEMAS
      : TOOL_SCHEMAS.filter((definition) => definition.name !== "question");
    return this.opts.brainClient ? [...base, BRAIN_TOOL_SCHEMA] : base;
  }

  setAskUser(askUser?: AskUser): void {
    if (this.askUser === askUser) return;
    this.askUser = askUser;
    this.systemPrompt = this.buildPrompt();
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
    this.systemPrompt = this.buildPrompt();
  }

  setModel(model: string): void {
    const trimmed = model.trim();
    if (trimmed) this.model = trimmed;
    this.clearFallbackIfActive();
  }

  private fallbackMatchesPrimary(fallback: AgentFallback): boolean {
    return (
      this.providerName.length > 0 &&
      fallback.name === this.providerName &&
      fallback.model === this.model
    );
  }

  private clearFallbackIfActive(): void {
    if (this.fallback && this.fallbackMatchesPrimary(this.fallback)) {
      this.fallback = undefined;
    }
  }

  setEffort(effort?: Effort): void {
    this.effort = effort;
  }

  getEffort(): Effort | undefined {
    return this.effort;
  }

  setProvider(provider: Provider, providerName?: string): void {
    this.opts.provider = provider;
    if (providerName !== undefined) this.providerName = providerName;
    this.clearFallbackIfActive();
  }

  setFallback(fallback?: AgentFallback): void {
    this.fallback = fallback;
  }

  setToolApprover(approver?: ToolApprover): void {
    this.approveTool = approver;
  }

  getFallback(): { name: string; model: string } | undefined {
    return this.fallback ? { name: this.fallback.name, model: this.fallback.model } : undefined;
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

  estimateContextTokens(): number {
    return estimateContextTokensFor(this.messages, this.systemPrompt, this.activeToolSchemas());
  }

  loadMessages(messages: readonly Message[]): void {
    this.messages.length = 0;
    this.messages.push(...messages);
    this.changes.clear();
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.undoEpoch++;
  }

  canCompact(): boolean {
    return hasCompactableHistory(this.messages);
  }

  async compact(
    signal?: AbortSignal,
  ): Promise<{ before: number; after: number; summarized: number; kept: number }> {
    if (signal?.aborted) throw new Error("compact aborted");
    if (!this.canCompact()) throw new Error("not enough conversation to compact");
    let keepStart = this.messages.length - 1;
    for (let index = this.messages.length - 1; index >= 0; index--) {
      if (this.messages[index]?.role === "user") {
        keepStart = index;
        break;
      }
    }
    const oldMessages = this.messages.slice(0, keepStart);
    const kept = this.messages.slice(keepStart);
    if (oldMessages.length === 0) throw new Error("not enough conversation to compact");
    const before = this.estimateContextTokens();
    const cap = 60_000;
    const marker = "[earlier transcript truncated]";
    const lines: string[] = [];
    let total = 0;
    let truncated = false;
    for (let index = oldMessages.length - 1; index >= 0; index--) {
      const message = oldMessages[index]!;
      let line: string;
      if (message.role === "assistant") {
        const calls = (message.toolCalls ?? [])
          .map((call) => `${call.name}(${call.arguments})`)
          .join("; ");
        line = `assistant: ${message.content}${calls ? ` [tool calls: ${calls}]` : ""}`;
      } else if (message.role === "tool") {
        line = `tool ${message.toolName ?? "result"}: ${message.content}`;
      } else {
        line = `${message.role}: ${message.content}`;
      }
      if (line.length > 4000) line = `${line.slice(0, 4000)}...`;
      if (total + line.length + 1 > cap - marker.length - 1) {
        truncated = true;
        break;
      }
      lines.unshift(line);
      total += line.length + 1;
    }
    if (truncated) lines.unshift(marker);
    const transcript = lines.join("\n");
    const summarySystem =
      "You compress conversation history for a coding agent. Produce a concise factual summary that preserves user goals, decisions, file paths, commands, errors, and open tasks. Do not call tools.";
    const summaryMessages: Message[] = [
      {
        role: "user",
        content: `Summarize this earlier conversation:\n\n${transcript}`,
      },
    ];
    let summary = "";
    try {
      for await (const event of this.opts.provider.stream({
        model: this.model,
        system: summarySystem,
        messages: summaryMessages,
        tools: [],
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        ...(this.onRetry ? { onRetry: this.onRetry } : {}),
        ...(signal ? { signal } : {}),
      })) {
        if (event.type === "text") summary += event.text;
      }
    } catch (error) {
      if (signal?.aborted) throw new Error("compact aborted");
      throw error;
    }
    if (signal?.aborted) throw new Error("compact aborted");
    const trimmed = summary.trim();
    if (!trimmed) throw new Error("compaction returned no summary");
    const summaryText = `Summary of earlier conversation:\n${trimmed}`;
    const firstKept = kept[0];
    const nextMessages: Message[] =
      firstKept?.role === "user"
        ? [{ role: "user", content: `${summaryText}\n\n${firstKept.content}` }, ...kept.slice(1)]
        : [{ role: "user", content: summaryText }, ...kept];
    const after = estimateContextTokensFor(nextMessages, this.systemPrompt, this.activeToolSchemas());
    if (this.session) await this.session.replace(nextMessages);
    this.messages.length = 0;
    this.messages.push(...nextMessages);
    return { before, after, summarized: oldMessages.length, kept: kept.length };
  }

  clear(): void {
    this.messages.length = 0;
    this.changes.clear();
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.undoEpoch++;
  }

  getUndoCount(): number {
    return this.undoStack.length;
  }

  getRedoCount(): number {
    return this.redoStack.length;
  }

  private async captureCurrentState(rel: string): Promise<FileSnapshot | undefined> {
    if (isSensitivePath(rel) && !this.allowSensitive) return undefined;
    try {
      const full = await resolveWorkspacePath(this.opts.cwd, rel);
      return await readSnapshotFile(full);
    } catch {
      return undefined;
    }
  }

  private async captureUndo(
    args: Record<string, unknown>,
  ): Promise<(FileSnapshot & { rel: string }) | undefined> {
    if (this.mode === "plan" || typeof args.path !== "string") return undefined;
    try {
      const full = await resolveWorkspacePath(this.opts.cwd, args.path);
      const root = await fs.realpath(this.opts.cwd);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (!rel || rel.startsWith("..")) return undefined;
      if (isSensitivePath(rel) && !this.allowSensitive) return undefined;
      const state = await readSnapshotFile(full);
      if (!state) return undefined;
      return { rel, ...state };
    } catch {
      return undefined;
    }
  }

  async undo(
    count = 1,
    signal?: AbortSignal,
  ): Promise<{ restored: string[]; remaining: number }> {
    if (this.mode === "plan") throw new Error("undo is not available in plan mode");
    if (!Number.isInteger(count) || count < 1) throw new Error("undo count must be a positive integer");
    if (signal?.aborted) throw new Error("undo cancelled");
    if (this.undoInFlight) throw new Error("undo or redo already in progress");
    if (this.undoStack.length === 0) throw new Error("nothing to undo");
    this.undoInFlight = true;
    const epoch = this.undoEpoch;
    try {
      const selected = this.undoStack
        .slice(-Math.min(count, this.undoStack.length))
        .reverse();
      const resolved: Array<{ entry: UndoEntry; full: string }> = [];
      for (const entry of selected) {
        if (isSensitivePath(entry.rel) && !this.allowSensitive) {
          throw new Error(`undo: ${entry.rel} is a sensitive path; enable sensitive access first`);
        }
        const full = await resolveWorkspacePath(this.opts.cwd, entry.rel);
        if (signal?.aborted) throw new Error("undo cancelled");
        if (epoch !== this.undoEpoch) {
          throw new Error("undo cancelled: conversation changed");
        }
        resolved.push({ entry, full });
      }
      if (signal?.aborted) throw new Error("undo cancelled");
      if (epoch !== this.undoEpoch) {
        throw new Error("undo cancelled: conversation changed");
      }
      const restored: string[] = [];
      let redoBroken = false;
      try {
        for (const { entry, full } of resolved) {
          applyFileSnapshot(full, entry);
          if (this.undoStack.at(-1) === entry) this.undoStack.pop();
          if (entry.after && !redoBroken) {
            this.redoStack.push(entry);
            if (this.redoStack.length > 50) this.redoStack.shift();
          } else {
            redoBroken = true;
            this.redoStack.length = 0;
          }
          if (entry.previousChange) this.changes.set(entry.rel, entry.previousChange);
          else this.changes.delete(entry.rel);
          restored.push(entry.rel);
        }
      } catch (error) {
        const already = restored.length > 0 ? ` (already restored: ${restored.join(", ")})` : "";
        throw new Error(`${errorMessage(error)}${already}`);
      }
      return { restored, remaining: this.undoStack.length };
    } finally {
      this.undoInFlight = false;
    }
  }

  async redo(
    count = 1,
    signal?: AbortSignal,
  ): Promise<{ restored: string[]; remaining: number }> {
    if (this.mode === "plan") throw new Error("redo is not available in plan mode");
    if (!Number.isInteger(count) || count < 1) throw new Error("redo count must be a positive integer");
    if (signal?.aborted) throw new Error("redo cancelled");
    if (this.undoInFlight) throw new Error("undo or redo already in progress");
    if (this.redoStack.length === 0) throw new Error("nothing to redo");
    this.undoInFlight = true;
    const epoch = this.undoEpoch;
    try {
      const selected = this.redoStack
        .slice(-Math.min(count, this.redoStack.length))
        .reverse();
      const resolved: Array<{ entry: UndoEntry; full: string; after: FileSnapshot }> = [];
      for (const entry of selected) {
        if (!entry.after) {
          throw new Error(`redo: ${entry.rel} has no redo snapshot; make a new edit to continue`);
        }
        if (isSensitivePath(entry.rel) && !this.allowSensitive) {
          throw new Error(`redo: ${entry.rel} is a sensitive path; enable sensitive access first`);
        }
        const full = await resolveWorkspacePath(this.opts.cwd, entry.rel);
        if (signal?.aborted) throw new Error("redo cancelled");
        if (epoch !== this.undoEpoch) {
          throw new Error("redo cancelled: conversation changed");
        }
        resolved.push({ entry, full, after: entry.after });
      }
      if (signal?.aborted) throw new Error("redo cancelled");
      if (epoch !== this.undoEpoch) {
        throw new Error("redo cancelled: conversation changed");
      }
      const restored: string[] = [];
      try {
        for (const { entry, full, after } of resolved) {
          applyFileSnapshot(full, after);
          if (this.redoStack.at(-1) === entry) this.redoStack.pop();
          this.undoStack.push(entry);
          if (this.undoStack.length > 50) this.undoStack.shift();
          if (entry.nextChange) this.changes.set(entry.rel, entry.nextChange);
          else this.changes.delete(entry.rel);
          restored.push(entry.rel);
        }
      } catch (error) {
        const already = restored.length > 0 ? ` (already redone: ${restored.join(", ")})` : "";
        throw new Error(`${errorMessage(error)}${already}`);
      }
      return { restored, remaining: this.redoStack.length };
    } finally {
      this.undoInFlight = false;
    }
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
    const toolContext = (signal?: AbortSignal) => ({
      cwd: this.opts.cwd,
      mode: this.mode,
      allowSensitive: this.allowSensitive,
      sandbox: this.bashSandbox,
      ...(this.opts.secrets ? { secrets: this.opts.secrets } : {}),
      ...(this.askUser ? { askUser: this.askUser } : {}),
      ...(this.opts.brainClient ? { brain: this.opts.brainClient } : {}),
      ...(signal ? { signal } : {}),
    });

    const user: Message = { role: "user", content: userText };
    this.messages.push(user);
    await this.persist(user);
    let usingFallbackForTurn = false;
    let fallbackCause: string | undefined;

    while (steps < this.maxSteps) {
      if (signal?.aborted) {
        yield { type: "error", message: "interrupted" };
        return;
      }
      steps++;
      let stepText = "";
      const calls: ToolCall[] = [];
      const fallback = this.fallback;
      const attempts: Array<{ provider: Provider; model: string; fallback?: AgentFallback }> = [];
      if (usingFallbackForTurn && fallback) {
        attempts.push({ provider: fallback.provider, model: fallback.model, fallback });
      } else {
        attempts.push({ provider: this.opts.provider, model: this.model });
        if (
          fallback &&
          !this.fallbackMatchesPrimary(fallback) &&
          !(fallback.provider === this.opts.provider && fallback.model === this.model)
        ) {
          attempts.push({ provider: fallback.provider, model: fallback.model, fallback });
        }
      }
      let primaryFailure: string | undefined;
      let stepSucceeded = false;
      for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex++) {
        const attempt = attempts[attemptIndex]!;
        const attemptUsage: Usage = {};
        let emitted = false;
        if (attempt.fallback && attemptIndex > 0) {
          yield {
            type: "fallback",
            name: attempt.fallback.name,
            model: attempt.fallback.model,
            reason: primaryFailure ?? "primary provider failed",
          };
        }
        try {
          const events = attempt.provider.stream({
            model: attempt.model,
            system: this.systemPrompt,
            messages: this.messages,
            tools: this.activeToolSchemas(),
            ...(this.effort ? { effort: this.effort } : {}),
            ...(this.sessionId ? { sessionId: this.sessionId } : {}),
            ...(this.onRetry ? { onRetry: this.onRetry } : {}),
            ...(signal ? { signal } : {}),
          });
          for await (const event of events) {
            if (event.type === "text") {
              stepText += event.text;
              emitted = true;
              yield { type: "text", text: event.text };
            } else if (event.type === "tool_call") {
              calls.push(event.call);
              emitted = true;
            } else if (event.type === "usage") {
              mergeUsage(attemptUsage, event.usage);
            }
          }
          if (stepText.trim().length === 0 && calls.length === 0) {
            throw new Error("provider returned no content");
          }
          mergeUsage(usage, attemptUsage);
          stepSucceeded = true;
          if (attempt.fallback) usingFallbackForTurn = true;
          break;
        } catch (error) {
          if (signal?.aborted) {
            yield { type: "error", message: "interrupted" };
            return;
          }
          const message = errorMessage(error);
          const canFallback =
            attemptIndex === 0 &&
            !attempt.fallback &&
            !usingFallbackForTurn &&
            !emitted &&
            attempts.length > 1;
          if (canFallback) {
            primaryFailure = message;
            fallbackCause = message;
            continue;
          }
          const primaryReason = primaryFailure ?? fallbackCause;
          const cleanMessage = attempt.fallback
            ? sanitizeTerminalText(message).replace(/\s+/g, " ").trim() || "provider request failed"
            : message;
          const cleanPrimary = primaryReason
            ? sanitizeTerminalText(primaryReason).replace(/\s+/g, " ").trim()
            : undefined;
          const finalMessage = attempt.fallback
            ? `fallback ${attempt.fallback.name}/${attempt.fallback.model} failed: ${cleanMessage}${cleanPrimary ? `; primary failed: ${cleanPrimary}` : ""}`
            : message;
          yield { type: "error", message: finalMessage };
          return;
        }
      }
      if (!stepSucceeded) {
        yield { type: "error", message: "provider failed" };
        return;
      }

      if (signal?.aborted) {
        yield { type: "error", message: "interrupted" };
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

      // Independent read-only calls can run concurrently; write/edit/bash and
      // question calls stay sequential and in order.
      if (
        calls.length > 1 &&
        calls.every((call) => call && READ_ONLY_TOOLS.has(call.name))
      ) {
        let batch:
          | Array<{ call: ToolCall; args: Record<string, unknown> }>
          | undefined;
        try {
          batch = calls.map((call) => ({
            call,
            args: parseToolArguments(call.arguments),
          }));
        } catch {
          batch = undefined;
        }
        if (batch) {
          if (signal?.aborted) {
            await this.persistSkipped(calls);
            yield { type: "error", message: "interrupted" };
            return;
          }
          const batchEntries = batch;
          const batchStarted = Date.now();
          let active = 0;
          const waiters: Array<() => void> = [];
          const acquireSlot = (): Promise<void> => {
            if (active < MAX_PARALLEL_READ_TOOLS) {
              active++;
              return Promise.resolve();
            }
            return new Promise((resolve) => waiters.push(resolve));
          };
          const releaseSlot = (): void => {
            const next = waiters.shift();
            if (next) next();
            else active--;
          };
          const executions = batchEntries.map((entry) => {
            const run = (async () => {
              await acquireSlot();
              try {
                return await this.toolRunner(entry.call.name, entry.args, toolContext(signal));
              } catch (error) {
                return { content: errorMessage(error), isError: true };
              } finally {
                releaseSlot();
              }
            })();
            const promise = run.then((result) => ({
              result,
              durationMs: Date.now() - batchStarted,
            }));
            return { ...entry, promise };
          });
          for (const entry of executions) {
            yield {
              type: "tool_start",
              name: entry.call.name,
              target: describeToolTarget(entry.call.name, entry.args),
            };
          }
          for (const entry of executions) {
            const { result, durationMs } = await entry.promise;
            toolCount++;
            const toolMessage: ToolMessage = {
              role: "tool",
              toolCallId: entry.call.id,
              toolName: entry.call.name,
              content: result.content,
              ...(result.isError ? { isError: true } : {}),
            };
            this.messages.push(toolMessage);
            await this.persist(toolMessage);
            const diff = toolDiffFromResult(result);
            yield {
              type: "tool",
              display: describeTool(entry.call.name, entry.args, result, durationMs),
              ...(diff ? { diff } : {}),
            };
          }
          if (signal?.aborted) {
            yield { type: "error", message: "interrupted" };
            return;
          }
          continue;
        }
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
        let snapshot:
          | { rel: string; existed: boolean; content?: Buffer; mode?: number }
          | undefined;
        if (!result) {
          yield { type: "tool_start", name: call.name, target: describeToolTarget(call.name, args) };
          if (this.mode === "ask" && MUTATING_TOOLS.has(call.name)) {
            const request: ToolApprovalRequest = {
              name: call.name,
              target: describeToolTarget(call.name, args),
              args,
            };
            const approver = this.approveTool;
            if (!approver) {
              result = {
                content: `ask mode requires interactive approval; ${call.name} was denied.`,
                isError: true,
              };
            } else {
              try {
                const approved = await approver(request, signal);
                if (!approved) {
                  result = {
                    content: `Permission denied by the user for ${call.name}.`,
                    isError: true,
                  };
                }
              } catch (error) {
                result = {
                  content: signal?.aborted
                    ? "Interrupted before execution."
                    : `approval failed: ${errorMessage(error)}`,
                  isError: true,
                };
              }
            }
          }
          if (!result) {
            if (call.name === "write" || call.name === "edit") {
              snapshot = await this.captureUndo(args);
            }
            try {
              result = await this.toolRunner(call.name, args, toolContext(signal));
            } catch (error) {
              result = { content: errorMessage(error), isError: true };
            }
          }
        }
        const durationMs = Date.now() - toolStarted;
        toolCount++;
        const previousChange = snapshot ? this.changes.get(snapshot.rel) : undefined;
        await this.recordChange(call.name, args, result);
        if (!result.isError && (call.name === "write" || call.name === "edit")) {
          this.redoStack.length = 0;
          if (snapshot) {
            const after = await this.captureCurrentState(snapshot.rel);
            const nextChange = this.changes.get(snapshot.rel);
            this.undoStack.push({
              ...snapshot,
              tool: call.name,
              ...(after ? { after } : {}),
              ...(previousChange ? { previousChange } : {}),
              ...(nextChange ? { nextChange: { ...nextChange } } : {}),
            });
            if (this.undoStack.length > 50) this.undoStack.shift();
          }
        }
        const toolMessage: ToolMessage = {
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          content: result.content,
          ...(result.isError ? { isError: true } : {}),
        };
        this.messages.push(toolMessage);
        await this.persist(toolMessage);
        const diff = toolDiffFromResult(result);
        yield {
          type: "tool",
          display: describeTool(call.name, args, result, durationMs),
          ...(diff ? { diff } : {}),
        };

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
