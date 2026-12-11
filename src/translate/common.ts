import type { ChatMessage, ChatTool, FinishReason, TokenUsage } from "../upstream/types.ts";
import { estimateJsonTokens, estimateTokens } from "../util/text.ts";
import { hashKey } from "../util/ids.ts";

export { estimateTokens };

export function contentText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

export function hasImages(messages: ChatMessage[]): boolean {
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part.type === "image_url") return true;
    }
  }
  return false;
}

export function estimateChatTokens(messages: ChatMessage[], tools?: ChatTool[]): number {
  let total = 2;
  for (const m of messages) {
    total += 3;
    total += estimateTokens(contentText(m.content));
    if (m.tool_calls) total += estimateJsonTokens(m.tool_calls) + 4;
    if (m.name) total += estimateTokens(m.name);
  }
  if (tools && tools.length > 0) total += estimateJsonTokens(tools) + 8;
  return total;
}

export function trimMessages(messages: ChatMessage[], maxTokens: number): ChatMessage[] {
  const system = messages.filter((m) => m.role === "system");
  const rest = messages.filter((m) => m.role !== "system");

  // Keep an assistant tool-call message and all of its tool results in the same
  // unit. Trimming between them would produce a Chat Completions history that
  // strict upstreams reject (a tool message without its assistant call).
  const units: ChatMessage[][] = [];
  for (let i = 0; i < rest.length; ) {
    const msg = rest[i]!;
    if (msg.role === "assistant" && (msg.tool_calls?.length ?? 0) > 0) {
      const unit: ChatMessage[] = [msg];
      let j = i + 1;
      while (j < rest.length && rest[j]!.role === "tool") {
        unit.push(rest[j]!);
        j++;
      }
      units.push(unit);
      i = j;
    } else {
      units.push([msg]);
      i++;
    }
  }

  let total = estimateChatTokens(system);
  const keep: ChatMessage[][] = [];
  for (let i = units.length - 1; i >= 0; i--) {
    const unit = units[i]!;
    const cost = estimateChatTokens(unit);
    if (total + cost > maxTokens && keep.length > 0) break;
    total += cost;
    keep.unshift(unit);
  }
  return [...system, ...keep.flat()];
}

/** Decode a base64 text payload without mangling non-ASCII UTF-8. */
export function decodeBase64Text(data: string): string {
  try {
    const binary = atob(data);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

export function firstUserText(messages: ChatMessage[]): string {
  for (const m of messages) {
    if (m.role === "user") {
      const text = contentText(m.content);
      if (text) return text;
    }
  }
  return "";
}

export function deriveSessionKey(opts: {
  explicit?: string | null;
  apiKey?: string;
  model: string;
  system?: string;
  firstUser?: string;
  prior?: string | null;
  metadataUserId?: string | null;
  promptCacheKey?: string | null;
}): string {
  if (opts.prior) return `prev:${opts.prior}`;
  if (opts.explicit) return `hdr:${hashKey("hdr", opts.explicit).slice(0, 40)}`;
  if (opts.promptCacheKey) return `pc:${hashKey("pc", opts.promptCacheKey).slice(0, 40)}`;
  if (opts.metadataUserId) return `uid:${hashKey("uid", opts.metadataUserId).slice(0, 40)}`;
  const seed = [opts.apiKey ?? "", opts.model, opts.system ?? "", opts.firstUser ?? ""].join("\0");
  return `conv:${hashKey("conv", seed).slice(0, 40)}`;
}

export function mapFinishReason(reason: FinishReason): "stop" | "length" | "tool_calls" | "content_filter" {
  switch (reason) {
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    default:
      return "stop";
  }
}

export function mergeAssistantToolCalls(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const msg of messages) {
    const last = out.at(-1);
    if (
      msg.role === "assistant" &&
      last &&
      last.role === "assistant" &&
      msg.tool_calls &&
      msg.tool_calls.length > 0 &&
      (last.tool_calls?.length ?? 0) > 0 &&
      !contentText(msg.content)
    ) {
      last.tool_calls = [...(last.tool_calls ?? []), ...msg.tool_calls];
      continue;
    }
    out.push({ ...msg });
  }
  return out;
}

export function toolOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
          if (typeof p.content === "string") return p.content;
          if (p.type === "image_url" || p.type === "image") return "[image attached]";
          if (typeof p.image_url === "object" && p.image_url && typeof (p.image_url as any).url === "string") {
            return `[image: ${(p.image_url as any).url}]`;
          }
        }
        return JSON.stringify(part);
      })
      .filter(Boolean)
      .join("\n");
  }
  if (output && typeof output === "object") {
    const o = output as Record<string, unknown>;
    if (typeof o.content === "string") return o.content;
    if (typeof o.text === "string") return o.text;
    return JSON.stringify(output);
  }
  return String(output ?? "");
}

export function ensureJsonArguments(value: string): string {
  if (!value) return "{}";
  try {
    JSON.parse(value);
    return value;
  } catch {
    return JSON.stringify({ input: value });
  }
}

export function usageToOpenAI(usage: TokenUsage): Record<string, unknown> {
  return {
    input_tokens: usage.inputTokens,
    input_tokens_details: { cached_tokens: usage.cachedTokens, cache_write_tokens: 0 },
    output_tokens: usage.outputTokens,
    output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
    total_tokens: usage.totalTokens || usage.inputTokens + usage.outputTokens,
  };
}

export function usageToAnthropic(usage: TokenUsage): Record<string, unknown> {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: usage.cachedTokens,
    cache_creation: null,
    inference_geo: null,
    output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
  };
}

