import type { FinishReason, TokenUsage, UpstreamEvent } from "./types.ts";
import { EMPTY_USAGE } from "./types.ts";
import { readSse } from "../util/sse.ts";
import { mintCallId } from "../util/ids.ts";

interface ToolState {
  id: string;
  syntheticId: boolean;
  name: string;
  started: boolean;
  pendingArgs: string;
}

export class UpstreamStreamError extends Error {
  constructor(
    message: string,
    readonly countQuota: boolean,
  ) {
    super(message);
    this.name = "UpstreamStreamError";
  }
}

function asRecord(v: unknown): Record<string, any> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null;
}

export function normalizeUsage(raw: unknown): TokenUsage {
  const u = asRecord(raw);
  if (!u) return { ...EMPTY_USAGE };
  const input = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const output = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const total = Number(u.total_tokens ?? input + output);
  const cached = Number(
    u.prompt_tokens_details?.cached_tokens ??
      u.input_tokens_details?.cached_tokens ??
      u.prompt_cache_hit_tokens ??
      u.cache_read_input_tokens ??
      0,
  );
  const reasoning = Number(
    u.completion_tokens_details?.reasoning_tokens ??
      u.output_tokens_details?.reasoning_tokens ??
      u.reasoning_tokens ??
      0,
  );
  return {
    inputTokens: Number.isFinite(input) ? input : 0,
    outputTokens: Number.isFinite(output) ? output : 0,
    reasoningTokens: Number.isFinite(reasoning) ? reasoning : 0,
    cachedTokens: Number.isFinite(cached) ? cached : 0,
    totalTokens: Number.isFinite(total) ? total : 0,
    raw: u,
  };
}

function normalizeFinish(reason: unknown): FinishReason {
  switch (reason) {
    case "stop":
    case "end_turn":
      return "stop";
    case "length":
    case "max_tokens":
      return "length";
    case "tool_calls":
    case "tool_use":
      return "tool_calls";
    case "function_call":
      return "function_call";
    case "content_filter":
    case "refusal":
      return "content_filter";
    default:
      return null;
  }
}

function textFromDelta(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        const p = asRecord(part);
        if (!p) return "";
        if (typeof p.text === "string") return p.text;
        if (typeof p.content === "string") return p.content;
        return "";
      })
      .join("");
  }
  return "";
}

function reasoningFromDelta(delta: Record<string, any>): string {
  if (typeof delta.reasoning_content === "string") return delta.reasoning_content;
  if (typeof delta.reasoning === "string") return delta.reasoning;
  if (typeof delta.thinking === "string") return delta.thinking;
  const r = asRecord(delta.reasoning);
  if (r && typeof r.text === "string") return r.text;
  return "";
}

/**
 * Parse an OpenAI Chat Completions SSE stream into dialect-neutral events.
 * Always expects an upstream stream (the CLI always sends stream: true).
 */
export async function* parseChatStream(
  response: Response,
  opts: { signal?: AbortSignal; chunkTimeoutMs: number; totalTimeoutMs: number; abort?: () => void },
): AsyncGenerator<UpstreamEvent> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") && contentType.includes("application/json")) {
    const json = (await response.json()) as Record<string, any>;
    yield* parseChatCompletion(json);
    return;
  }

  if (!response.body) {
    throw new Error("upstream returned an empty body");
  }

  let usage: TokenUsage | null = null;
  let finish: FinishReason = null;
  let sawPayload = false;
  let sawDone = false;
  let sawFinish = false;
  let emittedToolCount = 0;
  const tools = new Map<number, ToolState>();
  const wireToLogical = new Map<number, number>();
  const idToLogical = new Map<string, number>();
  let nextLogicalIndex = 0;
  const allocateLogicalIndex = (preferred: number): number => {
    const idx = !tools.has(preferred) ? preferred : nextLogicalIndex;
    nextLogicalIndex = Math.max(nextLogicalIndex, idx + 1);
    return idx;
  };

  for await (const wire of readSse(response.body, opts)) {
    if (wire.data === "[DONE]") {
      sawDone = true;
      break;
    }
    let chunk: Record<string, any>;
    try {
      chunk = JSON.parse(wire.data) as Record<string, any>;
    } catch {
      continue;
    }
    sawPayload = true;

    if (chunk.error) {
      const err = asRecord(chunk.error);
      yield {
        type: "error",
        message: String(err?.message ?? chunk.error),
        status: Number(err?.status ?? 0) || undefined,
      };
      return;
    }

    if (chunk.usage) {
      usage = normalizeUsage(chunk.usage);
      yield { type: "usage", usage };
    }

    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      const c = asRecord(choice);
      if (!c) continue;
      const delta = asRecord(c.delta) ?? asRecord(c.message) ?? {};

      const reasoning = reasoningFromDelta(delta);
      if (reasoning) yield { type: "reasoning", text: reasoning };

      const text = textFromDelta(delta.content);
      if (text) yield { type: "text", text };

      if (Array.isArray(delta.tool_calls)) {
        for (const raw of delta.tool_calls) {
          const tc = asRecord(raw);
          if (!tc) continue;
          const rawIndex = Number(tc.index ?? 0);
          const wireIndex = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
          const fn = asRecord(tc.function) ?? {};
          const hasExplicitId = typeof tc.id === "string" && tc.id.length > 0;
          const name = typeof fn.name === "string" ? fn.name : "";

          let index: number;
          let state: ToolState | undefined;
          if (hasExplicitId && idToLogical.has(tc.id)) {
            index = idToLogical.get(tc.id)!;
            state = tools.get(index);
          } else {
            const mapped = wireToLogical.get(wireIndex);
            const existing = mapped !== undefined ? tools.get(mapped) : undefined;
            if (hasExplicitId) {
              if (existing && !existing.started && existing.syntheticId) {
                index = mapped!;
                state = existing;
                state.id = tc.id;
                state.syntheticId = false;
                idToLogical.set(tc.id, index);
              } else if (!existing) {
                index = allocateLogicalIndex(wireIndex);
              } else {
                // Upstream reused a wire index (or omitted `index`) for a new
                // tool call with a distinct id. Allocate a new logical slot so
                // neither tool_start nor arguments collide with the prior call.
                index = nextLogicalIndex++;
              }
            } else if (existing) {
              index = mapped!;
              state = existing;
            } else {
              index = allocateLogicalIndex(wireIndex);
            }
          }

          if (!state) {
            state = {
              id: hasExplicitId ? tc.id : mintCallId(),
              syntheticId: !hasExplicitId,
              name,
              started: false,
              pendingArgs: "",
            };
            tools.set(index, state);
            wireToLogical.set(wireIndex, index);
            if (hasExplicitId) idToLogical.set(tc.id, index);
          } else if (name && !state.started) {
            state.name = name;
          }

          if (!state.started && state.name) {
            state.started = true;
            emittedToolCount++;
            yield { type: "tool_start", index, id: state.id, name: state.name };
            if (state.pendingArgs) {
              const buffered = state.pendingArgs;
              state.pendingArgs = "";
              yield { type: "tool_args", index, delta: buffered };
            }
          }
          if (typeof fn.arguments === "string" && fn.arguments) {
            if (state.started) {
              yield { type: "tool_args", index, delta: fn.arguments };
            } else {
              state.pendingArgs += fn.arguments;
            }
          }
        }
      }

      if (c.finish_reason) {
        finish = normalizeFinish(c.finish_reason);
        sawFinish = true;
      }
    }
  }

  // A proxy login page, an empty 200, or a dropped connection must not become
  // a successful empty/partial completion. A real stream ends with a finish
  // reason or the [DONE] sentinel.
  if (!sawPayload && !sawDone) {
    throw new UpstreamStreamError("upstream returned no SSE data", false);
  }
  if (!sawFinish && !sawDone) {
    throw new UpstreamStreamError("upstream stream ended before completion", true);
  }

  for (const [index, state] of tools) {
    if (!state.started && state.pendingArgs) {
      state.started = true;
      emittedToolCount++;
      yield { type: "tool_start", index, id: state.id, name: state.name };
      yield { type: "tool_args", index, delta: state.pendingArgs };
      state.pendingArgs = "";
    }
    if (state.started) yield { type: "tool_end", index };
  }
  yield { type: "finish", reason: finish ?? (emittedToolCount > 0 ? "tool_calls" : "stop") };
}

export function* parseChatCompletion(json: Record<string, any>): Generator<UpstreamEvent> {
  if (json.error) {
    const err = asRecord(json.error);
    yield {
      type: "error",
      message: String(err?.message ?? json.error),
      status: Number(err?.status ?? 0) || undefined,
    };
    return;
  }
  if (!Array.isArray(json.choices) || json.choices.length === 0) {
    throw new UpstreamStreamError("upstream returned no completion choices", false);
  }
  const choice = asRecord(json.choices[0]);
  const message = asRecord(choice?.message) ?? {};
  const reasoning = reasoningFromDelta(message);
  if (reasoning) yield { type: "reasoning", text: reasoning };
  const text = textFromDelta(message.content);
  if (text) yield { type: "text", text };

  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

  for (let index = 0; index < calls.length; index++) {
    const tc = asRecord(calls[index]);
    const fn = asRecord(tc?.function) ?? {};
    const id = typeof tc?.id === "string" && tc.id.length > 0 ? tc.id : mintCallId();
    const name = typeof fn.name === "string" ? fn.name : "";
    yield { type: "tool_start", index, id, name };
    const args = typeof fn.arguments === "string" ? fn.arguments : "";
    if (args) yield { type: "tool_args", index, delta: args };
    yield { type: "tool_end", index };
  }

  if (json.usage) yield { type: "usage", usage: normalizeUsage(json.usage) };
  yield {
    type: "finish",
    reason: normalizeFinish(choice?.finish_reason) ?? (calls.length > 0 ? "tool_calls" : "stop"),
  };
}

export function collectEvents(events: Iterable<UpstreamEvent>): {
  text: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason: FinishReason;
  usage: TokenUsage;
  error?: string;
  errorStatus?: number;
} {
  let text = "";
  let reasoning = "";
  const calls: Array<{ id: string; name: string; arguments: string }> = [];
  let finishReason: FinishReason = null;
  let usage: TokenUsage = { ...EMPTY_USAGE };
  let error: string | undefined;
  let errorStatus: number | undefined;

  for (const ev of events) {
    switch (ev.type) {
      case "text":
        text += ev.text;
        break;
      case "reasoning":
        reasoning += ev.text;
        break;
      case "tool_start":
        if (Number.isInteger(ev.index) && ev.index >= 0) {
          calls[ev.index] = { id: ev.id, name: ev.name, arguments: "" };
        }
        break;
      case "tool_args": {
        const call = Number.isInteger(ev.index) && ev.index >= 0 ? calls[ev.index] : undefined;
        if (call) call.arguments += ev.delta;
        break;
      }
      case "usage":
        usage = ev.usage;
        break;
      case "finish":
        finishReason = ev.reason;
        break;
      case "error":
        error = ev.message;
        errorStatus = ev.status;
        break;
      default:
        break;
    }
  }

  const toolCalls = calls.filter(Boolean);
  return {
    text,
    reasoning,
    toolCalls,
    finishReason: finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
    usage,
    error,
    errorStatus,
  };
}
