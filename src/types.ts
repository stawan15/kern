export type Mode = "auto" | "plan" | "ask";

export type Effort = "low" | "medium" | "high";

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON argument string as sent by the provider. */
  arguments: string;
}

export interface SystemMessage {
  role: "system";
  content: string;
}

export interface UserMessage {
  role: "user";
  content: string;
}

export interface AssistantMessage {
  role: "assistant";
  content: string;
  toolCalls?: ToolCall[];
}

export interface ToolMessage {
  role: "tool";
  toolCallId: string;
  toolName?: string;
  content: string;
  isError?: boolean;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
}

export type StreamEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "usage"; usage: Usage };

export interface RetryInfo {
  /** 1-based retry attempt number about to happen. */
  attempt: number;
  maxRetries: number;
  delayMs: number;
  reason: string;
  status?: number;
}

export interface ChatRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSchema[];
  /** Optional provider reasoning/effort level (basic low/medium/high mapping). */
  effort?: Effort;
  /** Stable conversation id used by providers that route/cache by session. */
  sessionId?: string;
  /** Called before sleeping between transient provider retries. */
  onRetry?: (info: RetryInfo) => void;
  signal?: AbortSignal;
}

export interface Provider {
  readonly id: string;
  stream(request: ChatRequest): AsyncIterable<StreamEvent>;
}

export interface ToolApprovalRequest {
  name: string;
  target: string;
  args: Record<string, unknown>;
}

/** Resolves true to allow a mutating tool call in ask mode, false to deny it. */
export type ToolApprover = (
  request: ToolApprovalRequest,
  signal?: AbortSignal,
) => Promise<boolean>;
