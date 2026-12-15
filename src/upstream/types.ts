export interface ChatToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | Array<Record<string, unknown>> | null;
  name?: string;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export interface ChatTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
  raw?: Record<string, unknown>;
}

export const EMPTY_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
  totalTokens: 0,
};

export type FinishReason =
  | "stop"
  | "length"
  | "tool_calls"
  | "content_filter"
  | "function_call"
  | null;

export type UpstreamEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_start"; index: number; id: string; name: string }
  | { type: "tool_args"; index: number; delta: string }
  | { type: "tool_end"; index: number }
  | { type: "usage"; usage: TokenUsage }
  | { type: "finish"; reason: FinishReason }
  | { type: "error"; message: string; status?: number };

export interface CollectedCompletion {
  text: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason: FinishReason;
  usage: TokenUsage;
}

export interface UpstreamRequest {
  baseUrl: string;
  body: Record<string, unknown>;
  sessionId: string;
  sessionCreatedAt?: number;
  projectId: string;
  apiKey: string;
  userAgent: string;
  headers?: Record<string, string>;
  headerTimeoutMs: number;
  chunkTimeoutMs: number;
  totalTimeoutMs: number;
}

export interface UpstreamCallOptions {
  sessionKey: string;
  model: string;
  signal?: AbortSignal;
  attempts?: number;
  country?: string | null;
  /** Fail over to a different exit when this request hits a quota 429. */
  allowQuotaFailover?: boolean;
  logger?: import("../util/log.ts").Logger;
}

