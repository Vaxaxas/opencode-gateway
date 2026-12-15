import type { ChatMessage, ChatTool, TokenUsage } from "../upstream/types.ts";
import { restoreToolName, type ToolAliasMap } from "../identity.ts";
import { badRequest, unsupported } from "../util/errors.ts";
import { estimateJsonTokens, estimateTokens } from "../util/text.ts";
import { hashKey, shortHash } from "../util/ids.ts";

export { estimateTokens };

export const SUPPORTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export function asRecord(v: unknown): Record<string, any> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null;
}

export function isSupportedImageMime(mime: string): boolean {
  const normalized = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return SUPPORTED_IMAGE_MIMES.has(normalized);
}

export function parseDataUrl(raw: string): { mime: string; isBase64: boolean; payload: string } | null {
  if (!/^data:/i.test(raw)) return null;
  const comma = raw.indexOf(",", 5);
  if (comma === -1) return null;
  const meta = raw.slice(5, comma);
  const payload = raw.slice(comma + 1);
  const tokens = meta ? meta.split(";").map((t) => t.trim()).filter(Boolean) : [];
  const first = tokens[0] ?? "";
  const mime =
    first && !first.includes("=") && first.toLowerCase() !== "base64"
      ? first.toLowerCase()
      : "application/octet-stream";
  const isBase64 = tokens.some((t) => t.toLowerCase() === "base64");
  return { mime, isBase64, payload };
}

export function normalizeImagePart(opts: {
  url?: unknown;
  mediaType?: unknown;
  data?: unknown;
  detail?: unknown;
  param?: string;
}): Record<string, unknown> {
  const detail = typeof opts.detail === "string" && opts.detail ? opts.detail : undefined;

  if (opts.data !== undefined) {
    const rawMime = opts.mediaType == null ? "image/png" : String(opts.mediaType);
    const mime = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!isSupportedImageMime(mime)) {
      throw unsupported(
        `Image MIME type '${mime || "unknown"}' is not supported; supported formats: png, jpeg, gif, webp`,
        opts.param,
      );
    }
    const data = typeof opts.data === "string" ? opts.data.trim() : "";
    if (!data) {
      throw badRequest("Base64 image data must not be empty", opts.param);
    }
    return {
      type: "image_url",
      image_url: { url: `data:${mime};base64,${data}`, ...(detail ? { detail } : {}) },
    };
  }

  const url = typeof opts.url === "string" ? opts.url.trim() : "";
  if (!url) {
    throw badRequest("Image URL must be a non-empty string", opts.param);
  }
  if (/^data:/i.test(url)) {
    const parsed = parseDataUrl(url);
    if (!parsed) {
      throw badRequest("Malformed image data URL", opts.param);
    }
    if (!isSupportedImageMime(parsed.mime)) {
      throw unsupported(
        `Image MIME type '${parsed.mime}' is not supported; supported formats: png, jpeg, gif, webp`,
        opts.param,
      );
    }
    if (!parsed.isBase64 || !parsed.payload.trim()) {
      throw badRequest("Image data URL must contain non-empty base64 data", opts.param);
    }
  }
  return {
    type: "image_url",
    image_url: { url, ...(detail ? { detail } : {}) },
  };
}

export function hasImageContent(messages: ChatMessage[]): boolean {
  return messages.some(
    (m) =>
      Array.isArray(m.content) &&
      m.content.some((part) => part && typeof part === "object" && (part as Record<string, unknown>).type === "image_url"),
  );
}

export function compactHistoryImages(
  messages: ChatMessage[],
  keepRecent = 2,
  stripRemote = false,
): ChatMessage[] {
  let remaining = Math.max(0, keepRecent);
  const out = new Array<ChatMessage>(messages.length);
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (!Array.isArray(msg.content)) {
      out[i] = msg;
      continue;
    }
    let changed = false;
    const nextContent = new Array<Record<string, unknown>>(msg.content.length);
    for (let j = msg.content.length - 1; j >= 0; j--) {
      const part = msg.content[j]!;
      if (part && typeof part === "object" && (part as Record<string, unknown>).type === "image_url") {
        const img = (part as Record<string, unknown>).image_url as Record<string, unknown> | string | undefined;
        const url = typeof img === "string" ? img : typeof img?.url === "string" ? img.url : "";
        if (/^data:/i.test(url) || stripRemote) {
          if (remaining > 0 && !stripRemote) {
            remaining--;
            nextContent[j] = part;
          } else {
            changed = true;
            nextContent[j] = { type: "text", text: "[previous image omitted]" };
          }
          continue;
        }
      }
      nextContent[j] = part;
    }
    out[i] = changed ? { ...msg, content: nextContent } : msg;
  }
  return out;
}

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
          const img = (part as Record<string, unknown>).image_url as Record<string, unknown> | string | undefined;
          const url = typeof img === "string" ? img : typeof img?.url === "string" ? img.url : "";
          total += /^data:/i.test(url) ? Math.max(256, Math.ceil(url.length / 4)) : 256;
        }
      }
    }
    if (m.tool_calls) total += estimateJsonTokens(m.tool_calls) + 4;
    if (m.name) total += estimateTokens(m.name);
  }
  if (tools && tools.length > 0) total += estimateJsonTokens(tools) + 8;
  return total;
}

function isSyntheticToolImageMessage(msg: ChatMessage): boolean {
  if (msg.role !== "user" || !Array.isArray(msg.content) || msg.content.length < 2) return false;
  const first = msg.content[0] as Record<string, unknown> | undefined;
  if (!first || first.type !== "text" || first.text !== "Image(s) returned by tool call:") return false;
  return msg.content
    .slice(1)
    .every((part) => part && typeof part === "object" && (part as Record<string, unknown>).type === "image_url");
}

export function trimMessages(messages: ChatMessage[], maxTokens: number): ChatMessage[] {
  const system = messages.filter((m) => m.role === "system");
  const rest = messages.filter((m) => m.role !== "system");

  // Keep an assistant tool-call message, all of its tool results, and any
  // immediately following synthetic tool-image user message in the same unit.
  // Trimming between them would orphan a tool result or a synthetic image note.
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
      if (j < rest.length && isSyntheticToolImageMessage(rest[j]!)) {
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

export function trimToBudget(
  messages: ChatMessage[],
  tools: ChatTool[],
  contextLimit: number,
  maxOutputTokens: number,
): ChatMessage[] {
  const toolTokens = tools.length > 0 ? estimateJsonTokens(tools) + 8 : 0;
  const budget = Math.max(1024, contextLimit - maxOutputTokens - toolTokens);
  return trimMessages(messages, budget);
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
    if (m.role !== "user") continue;
    const text = contentText(m.content);
    if (text) return text;
    if (Array.isArray(m.content) && m.content.length > 0) {
      const nonText = m.content
        .map((part) => {
          if (!part || typeof part !== "object") return "";
          const p = part as Record<string, unknown>;
          if (p.type === "image_url") {
            const img = p.image_url as Record<string, unknown> | string | undefined;
            return typeof img === "string" ? img : typeof img?.url === "string" ? img.url : "";
          }
          return JSON.stringify(p);
        })
        .filter(Boolean);
      if (nonText.length > 0) return `non-text:${shortHash(...nonText)}`;
    }
    return "";
  }
  return "";
}

export function tenantIdForApiKey(apiKey: string): string {
  const normalized = apiKey.trim() || "anonymous";
  return hashKey("tenant", normalized).slice(0, 32);
}

export function deriveSessionKey(opts: {
  kind: "responses" | "messages";
  priorSessionKey?: string | null;
  explicitSession?: string | null;
  conversationId?: string | null;
  tenantId?: string | null;
  apiKey: string;
  model: string;
  systemOrInstructions?: string | null;
  firstUser: string;
  clientSeed?: string | null;
}): string {
  if (opts.priorSessionKey) return opts.priorSessionKey;
  if (opts.explicitSession) {
    return opts.tenantId
      ? `hdr:${hashKey("hdr", opts.tenantId, opts.explicitSession).slice(0, 40)}`
      : `hdr:${hashKey("hdr", opts.explicitSession).slice(0, 40)}`;
  }
  if (opts.conversationId) {
    return opts.tenantId
      ? `conv:${hashKey("conversation", opts.tenantId, opts.conversationId).slice(0, 40)}`
      : `conv:${hashKey("conversation", opts.conversationId).slice(0, 40)}`;
  }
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

function isValidToolImageUrl(url: string): boolean {
  if (!url.trim()) return false;
  if (!/^data:/i.test(url)) return true;
  const parsed = parseDataUrl(url);
  return !!parsed && isSupportedImageMime(parsed.mime) && parsed.isBase64 && parsed.payload.trim().length > 0;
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
    if (!isValidToolImageUrl(url)) return null;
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
        const mime =
          typeof src.media_type === "string" && src.media_type.trim()
            ? src.media_type.trim().toLowerCase()
            : "image/png";
        const data = typeof src.data === "string" ? src.data.trim() : "";
        if (data && isSupportedImageMime(mime)) url = `data:${mime};base64,${data}`;
      } else if (src.type === "url" && typeof src.url === "string") {
        if (isValidToolImageUrl(src.url)) url = src.url;
      }
    } else if (typeof p.data === "string" && p.data.trim()) {
      const mime =
        typeof p.mimeType === "string" && p.mimeType.trim()
          ? p.mimeType.trim().toLowerCase()
          : "image/png";
      if (isSupportedImageMime(mime)) url = `data:${mime};base64,${p.data.trim()}`;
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
        if (p.type === "input_image" || p.type === "image_url" || p.type === "image") {
          const img = extractToolImagePart(p);
          if (img) {
            images.push(img);
          } else {
            texts.push("[Unsupported or empty tool image omitted]");
          }
          continue;
        }
        if (p.type === "search_result") {
          const title = typeof p.title === "string" ? p.title : "";
          const source = typeof p.source === "string" ? p.source : "";
          const header = title && source ? `[Search Result: ${title} (${source})]` : title || source ? `[Search Result: ${title || source}]` : "[Search Result]";
          const inner = Array.isArray(p.content) ? extractToolOutput(p.content).text : typeof p.content === "string" ? p.content : "";
          texts.push(inner ? `${header}\n${inner}` : header);
          continue;
        }
        if (p.type === "tool_reference" && typeof p.tool_name === "string" && p.tool_name) {
          texts.push(`[Tool reference: ${p.tool_name}]`);
          continue;
        }
        if (p.type === "document") {
          const src = asRecord(p.source);
          const title = typeof p.title === "string" && p.title ? p.title : "document";
          if (src?.type === "text" && typeof src.data === "string" && src.media_type !== "application/pdf") {
            texts.push(`[Document: ${title}]\n${src.data}`);
            continue;
          }
          if (src?.type === "content" && Array.isArray(src.content)) {
            const inner = extractToolOutput(src.content);
            if (inner.images.length > 0) images.push(...inner.images);
            if (inner.text) {
              texts.push(inner.text);
              continue;
            }
          }
          if (src?.type === "url" && typeof src.url === "string") {
            texts.push(`[Document: ${p.title ?? src.url}] ${src.url}`);
            continue;
          }
          if (src?.type === "base64" && typeof src.media_type === "string" && src.media_type.startsWith("text/")) {
            texts.push(`[Document: ${title}]\n${decodeBase64Text(String(src.data ?? ""))}`);
            continue;
          }
          texts.push("[Unsupported PDF/binary document omitted]");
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
    if (o.type === "input_image" || o.type === "image_url" || o.type === "image") {
      const img = extractToolImagePart(o);
      return img
        ? { text: "[Image attached in following user message]", images: [img] }
        : { text: "[Unsupported or empty tool image omitted]", images: [] };
    }
    if (Array.isArray(o.content)) return extractToolOutput(o.content);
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

/**
 * Anthropic requires every `tool_use.input` to be a JSON object. Normalize
 * empty, invalid, primitive, null, or array payloads into a JSON object.
 */
export function parseToolInputObject(value: string): { json: string; object: Record<string, unknown> } {
  const trimmed = value.trim();
  if (!trimmed) return { json: "{}", object: {} };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { json: trimmed, object: parsed as Record<string, unknown> };
    }
    const wrapped = { input: parsed };
    return { json: JSON.stringify(wrapped), object: wrapped };
  } catch {
    const wrapped = { input: value };
    return { json: JSON.stringify(wrapped), object: wrapped };
  }
}

export interface InjectedToolRemap {
  fromName: string;
  targetName: string;
  commandKey: string;
  allowedProps: Set<string>;
  propTypes?: Map<string, string>;
  timeoutInSeconds: boolean;
}

export interface DroppedToolRecord {
  name: string;
  argsLen: number;
}

export interface RemappedToolRecord {
  from: string;
  to: string;
}

function matchesJsonType(value: unknown, expectedType: string | undefined): boolean {
  if (!expectedType) return true;
  switch (expectedType) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return true;
  }
}

/**
 * When the model calls an injected OpenCode core tool (currently `shell`)
 * instead of an equivalent client tool (`bash`/`Bash`), check whether the client's
 * tool JSON schema safely accepts a `command`/`cmd` string with no other
 * unsatisfiable required parameters. Never remap if the target schema does not
 * match cleanly.
 */
export function findInjectedToolRemap(
  injectedName: string,
  clientTools: ChatTool[],
): InjectedToolRemap | null {
  if (injectedName !== "shell") return null;
  const bashTool =
    clientTools.find((t) => t.function.name === "bash") ??
    clientTools.find((t) => t.function.name.toLowerCase() === "bash");
  if (!bashTool) return null;
  const params = asRecord(bashTool.function.parameters);
  const props = asRecord(params?.properties);
  if (!props) return null;

  const pickStringKey = (key: string): boolean => {
    const prop = asRecord(props[key]);
    if (!prop) return false;
    return prop.type === undefined || prop.type === "string";
  };
  const commandKey = pickStringKey("command") ? "command" : pickStringKey("cmd") ? "cmd" : null;
  if (!commandKey) return null;

  const required = Array.isArray(params?.required) ? params.required.map(String) : [];
  if (required.some((k) => k !== commandKey)) return null;

  const propTypes = new Map<string, string>();
  for (const [key, rawSchema] of Object.entries(props)) {
    const schema = asRecord(rawSchema);
    if (schema && typeof schema.type === "string") {
      propTypes.set(key, schema.type);
    }
  }

  const timeoutProp = asRecord(props.timeout);
  const timeoutDesc = String(timeoutProp?.description ?? "");
  const timeoutInSeconds = /second/i.test(timeoutDesc) && !/milli/i.test(timeoutDesc);

  return {
    fromName: injectedName,
    targetName: bashTool.function.name,
    commandKey,
    allowedProps: new Set(Object.keys(props)),
    propTypes,
    timeoutInSeconds,
  };
}

/** Filter and adapt arguments from an injected `shell` call to a client `bash` schema. */
export function remapInjectedToolArgs(rawArgs: string, remap: InjectedToolRemap): string {
  const trimmed = rawArgs.trim();
  if (!trimmed) return "{}";
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return ensureJsonArguments(rawArgs);
  }
  const obj = asRecord(parsed);
  if (!obj) return parseToolInputObject(rawArgs).json;

  const out: Record<string, unknown> = {};
  const cmdVal =
    typeof obj.command === "string"
      ? obj.command
      : typeof obj[remap.commandKey] === "string"
        ? (obj[remap.commandKey] as string)
        : undefined;
  if (cmdVal !== undefined) {
    out[remap.commandKey] = cmdVal;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === "command" || k === remap.commandKey) continue;
    if (!remap.allowedProps.has(k)) continue;
    const expectedType = remap.propTypes?.get(k);
    if (k === "timeout" && typeof v === "number" && Number.isFinite(v)) {
      let nextTimeout = remap.timeoutInSeconds && v >= 1000 ? Math.max(1, Math.round(v / 1000)) : v;
      if (expectedType === "integer") nextTimeout = Math.round(nextTimeout);
      if (matchesJsonType(nextTimeout, expectedType)) out[k] = nextTimeout;
    } else if (matchesJsonType(v, expectedType)) {
      out[k] = v;
    }
  }
  return JSON.stringify(out);
}

/** Apply tool-alias restoration, injected-tool filtering, and schema-validated remapping consistently for non-streaming/storage paths. */
export function filterAndRemapToolCalls(
  toolCalls: Array<{ id: string; name: string; arguments: string }>,
  clientTools: ChatTool[],
  injectedTools: Set<string>,
  toolAliases?: ToolAliasMap,
): {
  accepted: Array<{ id: string; name: string; arguments: string }>;
  remapped: RemappedToolRecord[];
  dropped: DroppedToolRecord[];
} {
  const accepted: Array<{ id: string; name: string; arguments: string }> = [];
  const remapped: RemappedToolRecord[] = [];
  const dropped: DroppedToolRecord[] = [];
  for (const call of toolCalls) {
    const restoredName = restoreToolName(call.name, toolAliases);
    if (!injectedTools.has(restoredName)) {
      accepted.push(restoredName === call.name ? call : { ...call, name: restoredName });
      continue;
    }
    const remap = findInjectedToolRemap(restoredName, clientTools);
    if (remap) {
      remapped.push({ from: restoredName, to: remap.targetName });
      accepted.push({
        id: call.id,
        name: remap.targetName,
        arguments: remapInjectedToolArgs(call.arguments, remap),
      });
    } else {
      dropped.push({ name: restoredName, argsLen: call.arguments.length });
    }
  }
  return { accepted, remapped, dropped };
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
    output_tokens_details: { thinking_tokens: usage.reasoningTokens },
    server_tool_use: null,
    service_tier: null,
    speed: null,
  };
}
