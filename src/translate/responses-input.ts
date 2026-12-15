import type { Config } from "../config.ts";
import { resolveModelReasoningEffort, type ModelInfo, type ModelRegistry } from "../models.ts";
import type { Store, StoredResponse } from "../store.ts";
import type { ChatMessage, ChatTool } from "../upstream/types.ts";
import { badRequest, notFound, unsupported } from "../util/errors.ts";
import { mintResponseItemId } from "../util/ids.ts";
import {
  buildToolAliasMap,
  resolveEffectiveTools,
  resolveEnvHintForMessages,
  type RequestEnvHint,
  type ToolAliasMap,
} from "../identity.ts";
import {
  asRecord,
  compactHistoryImages,
  decodeBase64Text,
  deriveSessionKey,
  ensureJsonArguments,
  extractToolOutput,
  firstUserText,
  hasImageContent,
  normalizeImagePart,
  parseDataUrl,
  tenantIdForApiKey,
  trimToBudget,
} from "./common.ts";

export interface ResponsesPlan {
  requestedModel: string;
  upstreamModel: string;
  modelInfo: ModelInfo;
  messages: ChatMessage[];
  clientTools: ChatTool[];
  effectiveTools?: ChatTool[];
  originalTools: unknown[];
  customTools: Set<string>;
  injectedTools: Set<string>;
  toolAliases?: ToolAliasMap;
  toolChoice: unknown;
  parallelToolCalls: boolean;
  maxTokens: number;
  temperature: number | null;
  topP: number | null;
  stop: string[] | null;
  responseFormat: Record<string, unknown> | null;
  reasoningEffort: string | null;
  wantReasoning: boolean;
  stream: boolean;
  background: boolean;
  store: boolean;
  previousResponseId: string | null;
  conversationId: string | null;
  sessionKey: string;
  tenantId: string | null;
  inputItems: unknown[];
  originalInput: unknown;
  instructions: string | null;
  metadata: Record<string, string> | null;
  truncation: "auto" | "disabled";
  maxToolCalls: number | null;
  text: Record<string, unknown> | null;
  raw: Record<string, any>;
  prior: StoredResponse | null;
  envHint?: RequestEnvHint;
}

interface ConvertResult {
  messages: ChatMessage[];
  items: unknown[];
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      const p = asRecord(part);
      if (!p) return "";
      if (typeof p.text === "string") return p.text;
      if (typeof p.refusal === "string") return p.refusal;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function convertFile(part: Record<string, any>, index: number): Record<string, unknown> {
  if (typeof part.file_url === "string" && part.file_url) {
    return { type: "text", text: `[Attached file: ${part.filename ?? part.file_url}]` };
  }
  if (typeof part.file_data === "string") {
    const parsed = parseDataUrl(part.file_data);
    if (!parsed) {
      return { type: "text", text: `[Attached file: ${part.filename ?? "file"}]` };
    }
    const { mime, isBase64, payload } = parsed;
    if (mime.startsWith("image/")) {
      return normalizeImagePart({ url: part.file_data, param: `input[${index}].content` });
    }
    if (/^text\//.test(mime) || mime === "application/json") {
      let text = "";
      if (isBase64) {
        text = decodeBase64Text(payload);
      } else {
        try {
          text = decodeURIComponent(payload);
        } catch {
          text = payload;
        }
      }
      return { type: "text", text: `[File: ${part.filename ?? "file"}]\n${text}` };
    }
    throw unsupported(
      `File input (${mime}) is not supported by this gateway; extract the text client-side`,
      `input[${index}].content`,
    );
  }
  if (part.file_id) {
    throw unsupported(
      "input_file.file_id is not supported because the gateway cannot access OpenAI-hosted files",
      `input[${index}].content`,
    );
  }
  return { type: "text", text: `[Attached file: ${part.filename ?? "file"}]` };
}

function messageContent(parts: unknown, index: number, role: string): string | Array<Record<string, unknown>> {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  const out: Array<Record<string, unknown>> = [];
  for (const raw of parts) {
    const p = asRecord(raw);
    if (!p) continue;
    switch (p.type) {
      case "input_text":
      case "output_text":
      case "text":
        if (typeof p.text === "string") out.push({ type: "text", text: p.text });
        break;
      case "input_image": {
        const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
        if (p.file_id && !url) {
          throw unsupported(
            "input_image.file_id is not supported because the gateway cannot access OpenAI-hosted files",
            `input[${index}].content`,
          );
        }
        if (url !== undefined) {
          out.push(normalizeImagePart({ url, detail: p.detail, param: `input[${index}].content` }));
        }
        break;
      }
      case "input_file":
      case "file":
        out.push(convertFile(p, index));
        break;
      case "refusal":
        if (typeof p.refusal === "string") out.push({ type: "text", text: p.refusal });
        break;
      case "input_audio":
        throw unsupported("Audio input is not supported by this gateway", `input[${index}].content`);
      default:
        if (typeof p.text === "string") out.push({ type: "text", text: p.text });
        break;
    }
  }
  if (out.every((p) => p.type === "text")) {
    return out.map((p) => String(p.text)).join("");
  }
  if (role !== "user") {
    return out.map((p) => (typeof p.text === "string" ? p.text : "[image]")).join("\n");
  }
  return out;
}

function convertInput(
  input: unknown,
  opts: {
    customTools: Set<string>;
    resolveItem: (id: string) => unknown | null;
    baseMessages?: ChatMessage[];
    visited?: Set<string>;
  },
): ConvertResult {
  const messages: ChatMessage[] = [...(opts.baseMessages ?? [])];
  const items: unknown[] = [];
  if (input == null) return { messages, items };
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
    items.push({ type: "message", role: "user", content: [{ type: "input_text", text: input }] });
    return { messages, items };
  }
  if (!Array.isArray(input)) {
    throw badRequest("input must be a string or an array of items", "input");
  }

  const mergeAssistantText = (existing: ChatMessage["content"], next: string): string | null => {
    const prev = typeof existing === "string" ? existing : textFromContent(existing);
    if (prev && next) return `${prev}\n${next}`;
    return prev || next || null;
  };

  const pushAssistantCall = (call: { id: string; name: string; arguments: string }) => {
    const last = messages.at(-1);
    const toolCall = {
      id: call.id,
      type: "function" as const,
      function: { name: call.name, arguments: call.arguments },
    };
    if (last && last.role === "assistant") {
      last.tool_calls = [...(last.tool_calls ?? []), toolCall];
    } else {
      messages.push({ role: "assistant", content: null, tool_calls: [toolCall] });
    }
  };

  const pendingToolImages: Array<Record<string, unknown>> = [];
  const mergeUserContent = (
    images: Array<Record<string, unknown>>,
    content: ChatMessage["content"],
  ): Array<Record<string, unknown>> => {
    const existing = Array.isArray(content)
      ? content
      : typeof content === "string" && content
        ? [{ type: "text", text: content }]
        : [];
    return [{ type: "text", text: "Image(s) returned by tool call:" }, ...images, ...existing];
  };
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    messages.push({
      role: "user",
      content: mergeUserContent(pendingToolImages.splice(0), ""),
    });
  };

  const appendItem = (raw: unknown, index: number, visited: Set<string>, recordItem: boolean): void => {
    if (typeof raw === "string") {
      const content =
        pendingToolImages.length > 0 ? mergeUserContent(pendingToolImages.splice(0), raw) : raw;
      messages.push({ role: "user", content });
      if (recordItem) {
        items.push({ type: "message", role: "user", content: [{ type: "input_text", text: raw }] });
      }
      return;
    }
    const item = asRecord(raw);
    if (!item) return;
    if (recordItem) items.push(item);

    if (item.type === "item_reference") {
      const refId = String(item.id ?? "");
      if (visited.has(refId)) {
        throw badRequest(`Circular item_reference '${item.id}'`, `input[${index}]`);
      }
      const resolved = opts.resolveItem(refId);
      if (!resolved) {
        throw badRequest(`Unknown item_reference '${item.id}'`, `input[${index}]`);
      }
      const nextVisited = new Set(visited);
      nextVisited.add(refId);
      appendItem(resolved, index, nextVisited, false);
      return;
    }

    if (item.type === "message" || item.role) {
      const role = String(item.role ?? "user");
      if (!["user", "assistant", "system", "developer"].includes(role)) {
        throw badRequest(`Unsupported message role '${role}'`, `input[${index}].role`);
      }
      const content = messageContent(item.content, index, role);
      const mappedRole = role === "developer" ? "system" : (role as ChatMessage["role"]);
      if (mappedRole === "user" && pendingToolImages.length > 0) {
        messages.push({
          role: "user",
          content: mergeUserContent(pendingToolImages.splice(0), content as ChatMessage["content"]),
        });
      } else if (mappedRole === "assistant") {
        flushToolImages();
        const last = messages.at(-1);
        const text = typeof content === "string" ? content : textFromContent(content);
        if (last && last.role === "assistant") {
          // Merge assistant text onto the preceding assistant message (including
          // one carrying tool_calls) so subsequent function_call_output items
          // stay directly adjacent to assistant(tool_calls).
          last.content = mergeAssistantText(last.content, text);
        } else {
          messages.push({ role: "assistant", content: content as ChatMessage["content"] });
        }
      } else {
        flushToolImages();
        messages.push({ role: mappedRole, content: content as ChatMessage["content"] });
      }
      return;
    }

    if (item.type === "function_call") {
      flushToolImages();
      const rawArgs =
        typeof item.arguments === "string"
          ? item.arguments
          : item.arguments != null
            ? JSON.stringify(item.arguments)
            : "";
      pushAssistantCall({
        id: String(item.call_id ?? item.id ?? mintResponseItemId("call")),
        name: String(item.name ?? ""),
        arguments: ensureJsonArguments(rawArgs),
      });
      return;
    }

    if (item.type === "function_call_output") {
      const { text, images } = extractToolOutput(item.output);
      messages.push({
        role: "tool",
        tool_call_id: String(item.call_id ?? ""),
        content: text,
      });
      if (images.length > 0) pendingToolImages.push(...images);
      return;
    }

    if (item.type === "custom_tool_call") {
      flushToolImages();
      opts.customTools.add(String(item.name ?? ""));
      pushAssistantCall({
        id: String(item.call_id ?? item.id ?? mintResponseItemId("call")),
        name: String(item.name ?? ""),
        arguments: JSON.stringify({ input: String(item.input ?? "") }),
      });
      return;
    }

    if (item.type === "custom_tool_call_output") {
      const { text, images } = extractToolOutput(item.output);
      messages.push({
        role: "tool",
        tool_call_id: String(item.call_id ?? ""),
        content: text,
      });
      if (images.length > 0) pendingToolImages.push(...images);
      return;
    }

    if (item.type === "reasoning") {
      // Internal reasoning is not replayed into a plain Chat Completions model.
      return;
    }

    throw unsupported(`Responses input item type '${item.type}' is not supported`, `input[${index}]`);
  };

  const initialVisited = opts.visited ?? new Set<string>();
  for (let index = 0; index < input.length; index++) {
    appendItem(input[index], index, initialVisited, true);
  }

  flushToolImages();
  return { messages, items };
}

function convertTools(rawTools: unknown): {
  tools: ChatTool[];
  original: unknown[];
  custom: Set<string>;
} {
  const tools: ChatTool[] = [];
  const original: unknown[] = [];
  const custom = new Set<string>();
  if (!Array.isArray(rawTools)) return { tools, original, custom };
  for (let i = 0; i < rawTools.length; i++) {
    const raw = rawTools[i];
    const t = asRecord(raw);
    if (!t) continue;
    original.push(t);
    if (t.type === "function") {
      const src = asRecord(t.function) ?? t;
      const name = String(src.name ?? t.name ?? "");
      if (!name) throw badRequest(`tools[${i}] is missing a name`, `tools[${i}]`);
      tools.push({
        type: "function",
        function: {
          name,
          ...(src.description ? { description: String(src.description) } : {}),
          ...(src.parameters ? { parameters: src.parameters as Record<string, unknown> } : {}),
          ...(src.strict !== undefined ? { strict: !!src.strict } : {}),
        },
      });
      continue;
    }
    if (t.type === "custom") {
      const name = String(t.name ?? "");
      if (!name) throw badRequest(`tools[${i}] is missing a name`, `tools[${i}]`);
      custom.add(name);
      tools.push({
        type: "function",
        function: {
          name,
          description:
            String(t.description ?? "") +
            (t.format?.type === "grammar" ? " The input must follow the supplied grammar." : "") +
            " Put the complete raw tool input in the `input` string field.",
          parameters: {
            type: "object",
            properties: {
              input: { type: "string", description: "The complete raw input for the custom tool." },
            },
            required: ["input"],
            additionalProperties: false,
          },
        },
      });
      continue;
    }
    throw unsupported(
      `Built-in tool '${String(t.type)}' is not available: the free upstream has no server-side tool runtime`,
      `tools[${i}]`,
    );
  }
  return { tools, original, custom };
}

function convertToolChoice(choice: unknown): unknown {
  if (choice == null) return undefined;
  if (typeof choice === "string") {
    if (["auto", "none", "required"].includes(choice)) return choice;
    throw badRequest(`Unsupported tool_choice '${choice}'`, "tool_choice");
  }
  const c = asRecord(choice);
  if (!c) return undefined;
  if (c.type === "function") {
    const name = String(c.name ?? c.function?.name ?? "");
    if (!name) throw badRequest("tool_choice.function is missing a name", "tool_choice");
    return { type: "function", function: { name } };
  }
  if (c.type === "custom") {
    const name = String(c.name ?? "");
    if (!name) throw badRequest("tool_choice.custom is missing a name", "tool_choice");
    return { type: "function", function: { name } };
  }
  if (c.type === "allowed_tools") return "auto";
  throw unsupported(`tool_choice type '${c.type}' is not supported`, "tool_choice");
}

function convertFormat(body: Record<string, any>): Record<string, unknown> | null {
  const fmt = body.text?.format ?? body.response_format;
  if (!fmt) return null;
  const f = asRecord(fmt);
  if (!f) return null;
  if (f.type === "text") return null;
  if (f.type === "json_object") return { type: "json_object" };
  if (f.type === "json_schema") {
    const schema = f.schema ?? f.json_schema?.schema;
    if (!schema) throw badRequest("text.format.json_schema requires a schema", "text.format");
    return {
      type: "json_schema",
      json_schema: {
        name: String(f.name ?? f.json_schema?.name ?? "response"),
        schema,
        ...(f.strict !== undefined ? { strict: !!f.strict } : {}),
        ...(f.description ? { description: String(f.description) } : {}),
      },
    };
  }
  throw unsupported(`text.format type '${f.type}' is not supported`, "text.format");
}

function convertReasoning(
  body: Record<string, any>,
  supportedEfforts?: readonly string[],
): { effort: string | null; want: boolean } {
  const r = asRecord(body.reasoning);
  if (!r) return { effort: null, want: false };
  const effortRaw = typeof r.effort === "string" ? r.effort : null;
  const effort = resolveModelReasoningEffort(effortRaw, supportedEfforts);
  const want = !!(r.summary || (effort && effort !== "none") || r.generate_summary);
  return { effort, want };
}

export interface PrepareOptions {
  cfg: Config;
  registry: ModelRegistry;
  store: Store;
  apiKey: string;
  explicitSession?: string | null;
  envHint?: RequestEnvHint;
}

export function prepareResponses(body: Record<string, any>, opts: PrepareOptions): ResponsesPlan {
  const requestedModel = String(body.model ?? opts.cfg.defaultModel);
  const resolved = opts.registry.resolve(requestedModel);
  const info = resolved.info;

  if (body.background === true && body.stream === true) {
    throw badRequest("background responses cannot be streamed", "stream");
  }
  if (body.previous_response_id && body.conversation) {
    throw badRequest("previous_response_id and conversation cannot be used together", "previous_response_id");
  }

  const tenantId = opts.cfg.apiKeys.length > 1 ? tenantIdForApiKey(opts.apiKey) : null;

  const prior = body.previous_response_id
    ? opts.store.getResponse(String(body.previous_response_id), tenantId)
    : null;
  if (body.previous_response_id && !prior) {
    throw notFound(`Previous response '${body.previous_response_id}' was not found`);
  }

  const conversationId = body.conversation
    ? String(typeof body.conversation === "string" ? body.conversation : body.conversation.id ?? "")
    : null;
  if (body.conversation && !conversationId) {
    throw badRequest("conversation must be an id or an object with an id", "conversation");
  }

  const customTools = new Set<string>();
  const priorInput = prior?.inputItems ?? [];
  const priorOutput = prior?.outputItems ?? [];
  const conversationItems = conversationId ? opts.store.getConversationItems(conversationId, tenantId) : [];
  const itemIndex = new Map<string, unknown>();
  for (const item of [...priorInput, ...priorOutput, ...conversationItems]) {
    const rec = asRecord(item);
    if (rec && typeof rec.id === "string") itemIndex.set(rec.id, rec);
  }

  const rawBaseMessages =
    prior?.context && body.previous_response_id
      ? prior.context.filter((m) => m.role !== "system")
      : conversationItems.length > 0
        ? convertInput(conversationItems, {
            customTools,
            resolveItem: (id) => itemIndex.get(id) ?? null,
          }).messages
        : [];
  const baseMessages = compactHistoryImages(rawBaseMessages, info.vision ? 2 : 0, !info.vision);

  const converted = convertInput(body.input, {
    customTools,
    resolveItem: (id) => itemIndex.get(id) ?? null,
    baseMessages,
  });

  const instructions =
    typeof body.instructions === "string"
      ? body.instructions
      : Array.isArray(body.instructions)
        ? textFromContent(body.instructions)
        : null;

  const messages: ChatMessage[] = [];
  if (instructions) messages.push({ role: "system", content: instructions });
  messages.push(...converted.messages);

  if (messages.length === 0) {
    throw badRequest("input must contain at least one message", "input");
  }
  if (!info.vision && hasImageContent(messages)) {
    throw unsupported(`Model '${requestedModel}' does not support image inputs`, "input");
  }

  const { tools, original, custom } = convertTools(body.tools);
  for (const name of custom) customTools.add(name);
  const resolvedEnvHint = resolveEnvHintForMessages(messages, opts.cfg, opts.envHint);
  const effective = resolveEffectiveTools(tools, opts.cfg, resolvedEnvHint);
  const injectedTools = effective.injected;
  const toolChoice = convertToolChoice(body.tool_choice);
  const toolAliases = buildToolAliasMap({
    clientTools: tools,
    messages,
    toolChoice,
    cfg: opts.cfg,
  });
  const reasoning = convertReasoning(body, info.reasoningEfforts);
  const text = asRecord(body.text) ?? null;

  const rawMax = Number(body.max_output_tokens ?? 0);
  const maxTokens = rawMax > 0 ? Math.min(rawMax, info.output) : Math.min(info.output, 32_000);
  const temperature = body.temperature == null ? null : Number(body.temperature);
  const topP = body.top_p == null ? null : Number(body.top_p);
  const stop = Array.isArray(body.stop) ? body.stop.map(String) : typeof body.stop === "string" ? [body.stop] : null;

  const sessionKey = deriveSessionKey({
    kind: "responses",
    priorSessionKey: prior?.sessionKey,
    explicitSession: opts.explicitSession,
    conversationId,
    tenantId,
    apiKey: opts.apiKey,
    model: requestedModel,
    systemOrInstructions: instructions,
    firstUser: firstUserText(converted.messages),
    clientSeed: body.prompt_cache_key ?? body.user ?? body.safety_identifier ?? "",
  });

  let maxToolCalls: number | null = null;
  if (body.max_tool_calls != null) {
    const rawMaxToolCalls = body.max_tool_calls;
    const parsedMaxToolCalls =
      typeof rawMaxToolCalls === "number"
        ? rawMaxToolCalls
        : typeof rawMaxToolCalls === "string" && rawMaxToolCalls.trim() !== ""
          ? Number(rawMaxToolCalls)
          : NaN;
    if (!Number.isInteger(parsedMaxToolCalls) || parsedMaxToolCalls < 0) {
      throw badRequest("max_tool_calls must be a non-negative integer", "max_tool_calls");
    }
    maxToolCalls = parsedMaxToolCalls;
  }

  return {
    requestedModel,
    upstreamModel: resolved.upstream,
    modelInfo: info,
    messages,
    clientTools: tools,
    effectiveTools: effective.tools,
    originalTools: original,
    customTools,
    injectedTools,
    toolAliases,
    toolChoice,
    parallelToolCalls: body.parallel_tool_calls !== false,
    maxTokens,
    temperature: Number.isFinite(temperature) ? temperature : null,
    topP: Number.isFinite(topP) ? topP : null,
    stop,
    responseFormat: convertFormat(body),
    reasoningEffort: reasoning.effort,
    wantReasoning: reasoning.want,
    stream: body.stream === true,
    background: body.background === true,
    store: body.store !== false,
    previousResponseId: body.previous_response_id ? String(body.previous_response_id) : null,
    conversationId,
    sessionKey,
    tenantId,
    inputItems: converted.items,
    originalInput: body.input,
    instructions,
    metadata: body.metadata ?? null,
    truncation: body.truncation === "auto" ? "auto" : "disabled",
    maxToolCalls,
    text,
    raw: body,
    prior,
    envHint: resolvedEnvHint,
  };
}

export function applyTruncation(plan: ResponsesPlan): ChatMessage[] {
  if (plan.truncation !== "auto") return plan.messages;
  return trimToBudget(
    plan.messages,
    plan.effectiveTools ?? plan.clientTools,
    plan.modelInfo.context,
    plan.maxTokens,
  );
}
