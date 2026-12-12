import type { ChatMessage, ChatTool, TokenUsage } from "../upstream/types.ts";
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

export function estimateChatTokens(messages: ChatMessage[], tools?: ChatTool[]): number {
  let total = 2;
  for (const m of messages) {
    total += 3;
    total += estimateTokens(contentText(m.content));
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part === "object" && (part as Record<string, unknown>).type === "image_url") {
          total += 256;
        }
      }
    }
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
  kind: "responses" | "messages";
  priorSessionKey?: string | null;
  explicitSession?: string | null;
  conversationId?: string | null;
  apiKey: string;
  model: string;
  systemOrInstructions?: string | null;
  firstUser: string;
  clientSeed?: string | null;
}): string {
  if (opts.priorSessionKey) return opts.priorSessionKey;
  if (opts.explicitSession) return `hdr:${hashKey("hdr", opts.explicitSession).slice(0, 40)}`;
  if (opts.conversationId) return `conv:${hashKey("conversation", opts.conversationId).slice(0, 40)}`;
  const prefix = opts.kind === "responses" ? "resp" : "msg";
  return `${prefix}:${hashKey(
    opts.kind,
    opts.apiKey,
    opts.model,
    opts.systemOrInstructions ?? "",
    opts.firstUser,
    opts.clientSeed ?? "",
  ).slice(0, 40)}`;
}

export interface ExtractedToolOutput {
  text: string;
  images: Array<Record<string, unknown>>;
}

function extractToolImagePart(p: Record<string, unknown>): Record<string, unknown> | null {
  if (p.type === "input_image" || p.type === "image_url") {
    const rawUrl = p.image_url;
    const url =
      typeof rawUrl === "string"
        ? rawUrl
        : rawUrl && typeof rawUrl === "object" && typeof (rawUrl as Record<string, unknown>).url === "string"
          ? String((rawUrl as Record<string, unknown>).url)
          : "";
    if (!url) return null;
    const detail =
      typeof p.detail === "string"
        ? p.detail
        : rawUrl && typeof rawUrl === "object" && typeof (rawUrl as Record<string, unknown>).detail === "string"
          ? String((rawUrl as Record<string, unknown>).detail)
          : undefined;
    return {
      type: "image_url",
      image_url: { url, ...(detail ? { detail } : {}) },
    };
  }
  if (p.type === "image") {
    const src = p.source && typeof p.source === "object" ? (p.source as Record<string, unknown>) : null;
    let url = "";
    if (src) {
      if (src.type === "base64") {
        const mime = typeof src.media_type === "string" && src.media_type ? src.media_type : "image/png";
        const data = typeof src.data === "string" ? src.data : "";
        if (data) url = `data:${mime};base64,${data}`;
      } else if (src.type === "url" && typeof src.url === "string") {
        url = src.url;
      }
    } else if (typeof p.data === "string" && p.data) {
      const mime = typeof p.mimeType === "string" && p.mimeType ? p.mimeType : "image/png";
      url = `data:${mime};base64,${p.data}`;
    }
    if (!url) return null;
    return { type: "image_url", image_url: { url } };
  }
  return null;
}

export function extractToolOutput(output: unknown): ExtractedToolOutput {
  if (typeof output === "string") return { text: output, images: [] };
  if (Array.isArray(output)) {
    const texts: string[] = [];
    const images: Array<Record<string, unknown>> = [];
    for (const part of output) {
      if (typeof part === "string") {
        if (part) texts.push(part);
        continue;
      }
      if (part && typeof part === "object") {
        const p = part as Record<string, unknown>;
        const img = extractToolImagePart(p);
        if (img) {
          images.push(img);
          continue;
        }
        if (typeof p.text === "string") {
          if (p.text) texts.push(p.text);
          continue;
        }
        if (typeof p.content === "string") {
          if (p.content) texts.push(p.content);
          continue;
        }
      }
      texts.push(JSON.stringify(part));
    }
    const joined = texts.filter(Boolean).join("\n");
    return {
      text: joined || (images.length > 0 ? "[Image attached in following user message]" : ""),
      images,
    };
  }
  if (output && typeof output === "object") {
    const o = output as Record<string, unknown>;
    if (typeof o.content === "string") return { text: o.content, images: [] };
    if (typeof o.text === "string") return { text: o.text, images: [] };
    return { text: JSON.stringify(output), images: [] };
  }
  return { text: String(output ?? ""), images: [] };
}

export function toolOutputText(output: unknown): string {
  return extractToolOutput(output).text;
}

export function ensureJsonArguments(value: string): string {
  if (!value || !value.trim()) return "{}";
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
