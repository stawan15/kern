import { firstLine, sanitizeTerminalText, truncate } from "../util/format.ts";
import { bashTool } from "./bash.ts";
import { brainSearchTool } from "./brain.ts";
import { editTool } from "./edit.ts";
import { globTool } from "./glob.ts";
import { grepTool } from "./grep.ts";
import { questionTool } from "./question.ts";
import { readTool } from "./read.ts";
import { writeTool } from "./write.ts";
import type { Tool, ToolContext, ToolResult } from "./types.ts";
import { validateToolArguments } from "./validate.ts";

export const TOOLS: Tool[] = [readTool, writeTool, editTool, bashTool, grepTool, globTool, questionTool];
export const TOOL_SCHEMAS = TOOLS.map((tool) => tool.definition);
export const BRAIN_TOOL_SCHEMA = brainSearchTool.definition;

const PLAN_ALLOWED_TOOLS = new Set(["read", "grep", "glob", "question", "brain_search"]);

export function getTool(name: string): Tool | undefined {
  if (name === "brain_search") return brainSearchTool;
  return TOOLS.find((tool) => tool.definition.name === name);
}

export interface ToolDisplay {
  name: string;
  target: string;
  detail?: string;
  ok: boolean;
  durationMs: number;
}

function rawToolTarget(name: string, args: Record<string, unknown>): string {
  if (name === "brain_search") return firstLine(String(args.query ?? ""));
  if (name === "bash") return firstLine(String(args.command ?? ""));
  if (name === "grep" || name === "glob") {
    const pattern = String(args.pattern ?? "");
    const where = typeof args.path === "string" && args.path.trim() ? ` in ${args.path.trim()}` : "";
    return `${pattern}${where}`;
  }
  if (name === "question") {
    const questions = Array.isArray(args.questions) ? args.questions : [];
    const first = questions[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const entry = first as Record<string, unknown>;
      const header = typeof entry.header === "string" ? entry.header.trim() : "";
      const question = typeof entry.question === "string" ? entry.question.trim() : "";
      const text = header && question ? `${header}: ${question}` : question || header;
      if (!text && questions.length > 1) return `${questions.length} questions`;
      if (text) return questions.length > 1 ? `${text} (+${questions.length - 1} more)` : text;
    }
    return questions.length > 0 ? `${questions.length} questions` : "";
  }
  return String(args.path ?? "");
}

export function describeToolTarget(name: string, args: Record<string, unknown>): string {
  const raw = sanitizeTerminalText(rawToolTarget(name, args));
  return truncate(raw.replace(/\s+/g, " ").trim() || "(no arguments)", 72);
}

export function describeTool(
  name: string,
  args: Record<string, unknown>,
  result: ToolResult,
  durationMs: number,
): ToolDisplay {
  const ok = !result.isError;
  const target = describeToolTarget(name, args);
  let detail: string | undefined;

  if (!ok) {
    detail = truncate(sanitizeTerminalText(firstLine(result.content)), 72);
  } else if (name === "read") {
    detail =
      typeof result.meta?.entries === "number"
        ? `${result.meta.entries} entries`
        : `${String(result.meta?.lines ?? 0)} lines`;
  } else if (name === "write") {
    detail = `${String(result.meta?.lines ?? 0)} lines`;
  } else if (name === "edit") {
    detail = `+${String(result.meta?.added ?? 0)} -${String(result.meta?.removed ?? 0)}`;
  } else if (name === "brain_search") {
    detail = `${String(result.meta?.results ?? 0)} results`;
  } else if (name === "grep") {
    const mode = result.meta?.mode;
    detail =
      mode === "files" || mode === "count"
        ? `${String(result.meta?.files ?? 0)} files`
        : `${String(result.meta?.matches ?? 0)} matches`;
  } else if (name === "glob") {
    detail = `${String(result.meta?.shown ?? 0)} files`;
  } else if (name === "bash" && result.meta?.timedOut) {
    detail = "timeout";
  } else if (name === "bash" && result.meta?.sandboxed) {
    detail = "sandboxed";
  } else if (name === "question") {
    const answers = result.meta?.answers;
    detail = Array.isArray(answers)
      ? `${answers.filter((entry) => Array.isArray(entry) && entry.length > 0).length}/${answers.length} answered`
      : "answered";
  }

  return { name: sanitizeTerminalText(name), target, ...(detail ? { detail } : {}), ok, durationMs };
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (ctx.signal?.aborted) {
    return { content: "Aborted before execution.", isError: true };
  }
  if (ctx.mode === "plan" && !PLAN_ALLOWED_TOOLS.has(name)) {
    return {
      content: `Plan mode is read-only: ${name} is disabled. Describe the change in your plan instead.`,
      isError: true,
    };
  }
  if (name === "brain_search" && !ctx.brain) {
    return {
      content: "brain_search is not enabled (start kern with --brain or KERN_BRAIN=1).",
      isError: true,
    };
  }
  const tool = getTool(name);
  if (!tool) {
    return { content: `Unknown tool: ${name}`, isError: true };
  }
  const invalid = validateToolArguments(tool.definition.parameters, args);
  if (invalid) return { content: invalid, isError: true };
  try {
    return await tool.execute(args, ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: message, isError: true };
  }
}

export { executeTool as runTool };
