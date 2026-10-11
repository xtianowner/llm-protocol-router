export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** Tool definition; `parameters` is a JSON Schema. */
export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Message {
  role: Role;
  content?: string;
  /** assistant message that requested tool calls */
  toolCalls?: ToolCall[];
  /** role "tool": the id of the call being answered */
  toolCallId?: string;
}

export type FinishReason = "stop" | "tool_use" | "length" | "content_filter" | "other";

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  usage: Usage;
  /** raw parsed JSON body from the provider (debug) */
  raw: unknown;
}

export interface StreamChunk {
  deltaText: string;
  deltaToolCall: ToolCall | null;
  finishReason: FinishReason | null;
  usage: Usage;
  raw?: unknown;
}

export interface CallOptions {
  tools?: Tool[];
  /** `{type: "json_object"}` etc. OpenAI Chat / Responses honour it; Anthropic ignores it (no JSON mode). */
  responseFormat?: { type: string; [k: string]: unknown };
  /** extra wire-level parameters merged over the role's defaults from models.yaml (snake_case, e.g. max_tokens) */
  params?: Record<string, unknown>;
  signal?: AbortSignal;
  /** per-request timeout; default 120000 ms */
  timeoutMs?: number;
}
