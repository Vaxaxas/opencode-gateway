import type { Config } from "../config.ts";
import type { ModelInfo, ModelRegistry } from "../models.ts";
import type { Store, StoredResponse } from "../store.ts";
import type { ChatMessage, ChatTool, FinishReason, TokenUsage, UpstreamEvent } from "../upstream/types.ts";
import { EMPTY_USAGE } from "../upstream/types.ts";
import { GatewayError, badRequest, notFound, unsupported } from "../util/errors.ts";
import { hashKey, mintReasoningItemId, mintResponseItemId } from "../util/ids.ts";
import { CORE_TOOL_NAMES } from "../identity.ts";
import { decodeBase64Text, estimateChatTokens, estimateTokens, firstUserText, toolOutputText, trimMessages } from "./common.ts";
import { usageToOpenAI } from "./common.ts";
import type { SseWriter } from "../util/sse.ts";

export interface ResponsesPlan {
  requestedModel: string;
  upstreamModel: string;
  modelInfo: ModelInfo;
  messages: ChatMessage[];
  clientTools: ChatTool[];
  originalTools: unknown[];
  customTools: Set<string>;
  injectedTools: Set<string>;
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
  inputItems: unknown[];
  originalInput: unknown;
  instructions: string | null;
  metadata: Record<string, string> | null;
  truncation: "auto" | "disabled";
  maxToolCalls: number | null;
  text: Record<string, unknown> | null;
  raw: Record<string, any>;
  prior: StoredResponse | null;
}

interface ConvertResult {
  messages: ChatMessage[];
  items: unknown[];
}

function asRecord(v: unknown): Record<string, any> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null;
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

function imagePart(url: string, detail?: string): Record<string, unknown> {
  return {
    type: "image_url",
    image_url: { url, ...(detail ? { detail } : {}) },
  };
}

function convertFile(part: Record<string, any>, index: number): Record<string, unknown> {
  if (typeof part.file_url === "string" && part.file_url) {
    return { type: "text", text: `[Attached file: ${part.filename ?? part.file_url}]` };
  }
  if (typeof part.file_data === "string") {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(part.file_data);
    if (!match) {
      return { type: "text", text: `[Attached file: ${part.filename ?? "file"}]` };
    }
    const mime = match[1] ?? "application/octet-stream";
    const isBase64 = !!match[2];
    if (/^text\//.test(mime) || mime === "application/json") {
      let text = "";
      if (isBase64) {
        text = decodeBase64Text(match[3] ?? "");
      } else {
        try {
          text = decodeURIComponent(match[3] ?? "");
        } catch {
          text = match[3] ?? "";
        }
      }
      return { type: "text", text: `[File: ${part.filename ?? "file"}]\n${text}` };
    }
    throw unsupported(
      `File input (${mime}) is not supported by the text-only free models; extract the text client-side`,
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
        if (typeof url === "string" && url) out.push(imagePart(url, p.detail));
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
  if (role === "assistant") {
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

  const pushAssistantCall = (call: { id: string; name: string; arguments: string }) => {
    const last = messages.at(-1);
    const toolCall = {
      id: call.id,
      type: "function" as const,
      function: { name: call.name, arguments: call.arguments },
    };
    if (last && last.role === "assistant" && last.tool_calls?.length && !last.content) {
      last.tool_calls.push(toolCall);
    } else {
      messages.push({ role: "assistant", content: null, tool_calls: [toolCall] });
    }
  };

  for (let index = 0; index < input.length; index++) {
    const raw = input[index];
    if (typeof raw === "string") {
      messages.push({ role: "user", content: raw });
      items.push({ type: "message", role: "user", content: [{ type: "input_text", text: raw }] });
      continue;
    }
    const item = asRecord(raw);
    if (!item) continue;
    items.push(item);

    if (item.type === "item_reference") {
      const resolved = opts.resolveItem(String(item.id ?? ""));
      if (!resolved) {
        throw badRequest(`Unknown item_reference '${item.id}'`, `input[${index}]`);
      }
      const nested = convertInput([resolved], opts);
      messages.push(...nested.messages);
      continue;
    }

    if (item.type === "message" || item.role) {
      const role = String(item.role ?? "user");
      if (!["user", "assistant", "system", "developer"].includes(role)) {
        throw badRequest(`Unsupported message role '${role}'`, `input[${index}].role`);
      }
      const content = messageContent(item.content, index, role);
      const mappedRole = role === "developer" ? "system" : (role as ChatMessage["role"]);
      messages.push({ role: mappedRole, content: content as ChatMessage["content"] });
      continue;
    }

    if (item.type === "function_call") {
      pushAssistantCall({
        id: String(item.call_id ?? item.id ?? mintResponseItemId("call")),
        name: String(item.name ?? ""),
        arguments: String(item.arguments ?? "{}"),
      });
      continue;
    }

    if (item.type === "function_call_output") {
      messages.push({
        role: "tool",
        tool_call_id: String(item.call_id ?? ""),
        content: toolOutputText(item.output),
      });
      continue;
    }

    if (item.type === "custom_tool_call") {
      opts.customTools.add(String(item.name ?? ""));
      pushAssistantCall({
        id: String(item.call_id ?? item.id ?? mintResponseItemId("call")),
        name: String(item.name ?? ""),
        arguments: JSON.stringify({ input: String(item.input ?? "") }),
      });
      continue;
    }

    if (item.type === "custom_tool_call_output") {
      messages.push({
        role: "tool",
        tool_call_id: String(item.call_id ?? ""),
        content: toolOutputText(item.output),
      });
      continue;
    }

    if (item.type === "reasoning") {
      // Internal reasoning is not replayed into a plain Chat Completions model.
      continue;
    }

    throw unsupported(`Responses input item type '${item.type}' is not supported`, `input[${index}]`);
  }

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

function convertReasoning(body: Record<string, any>): { effort: string | null; want: boolean } {
  const r = asRecord(body.reasoning);
  if (!r) return { effort: null, want: false };
  const effortRaw = typeof r.effort === "string" ? r.effort : null;
  const effort =
    effortRaw === "xhigh" ? "high" : effortRaw === "minimal" ? "low" : effortRaw;
  const want = !!(r.summary || r.effort || r.generate_summary);
  return { effort, want };
}

export interface PrepareOptions {
  cfg: Config;
  registry: ModelRegistry;
  store: Store;
  apiKey: string;
  explicitSession?: string | null;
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

  const prior = body.previous_response_id
    ? opts.store.getResponse(String(body.previous_response_id))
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
  const priorOutput = prior?.outputItems ?? [];
  const conversationItems = conversationId ? opts.store.getConversationItems(conversationId) : [];
  const itemIndex = new Map<string, unknown>();
  for (const item of [...priorOutput, ...conversationItems]) {
    const rec = asRecord(item);
    if (rec && typeof rec.id === "string") itemIndex.set(rec.id, rec);
  }

  const baseMessages =
    prior?.context && body.previous_response_id
      ? prior.context.filter((m) => m.role !== "system")
      : conversationItems.length > 0
        ? convertInput(conversationItems, {
            customTools,
            resolveItem: (id) => itemIndex.get(id) ?? null,
          }).messages
        : [];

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
  for (const msg of converted.messages) {
    if (msg.role === "system" && body.previous_response_id) continue;
    messages.push(msg);
  }

  if (messages.length === 0) {
    throw badRequest("input must contain at least one message", "input");
  }

  const { tools, original, custom } = convertTools(body.tools);
  for (const name of custom) customTools.add(name);
  const clientToolNames = new Set(tools.map((t) => t.function.name));
  const injectedTools = new Set(
    opts.cfg.injectCoreTools ? [...CORE_TOOL_NAMES].filter((name) => !clientToolNames.has(name)) : [],
  );
  const reasoning = convertReasoning(body);
  const text = asRecord(body.text) ?? null;

  const rawMax = Number(body.max_output_tokens ?? 0);
  const maxTokens = rawMax > 0 ? Math.min(rawMax, info.output) : Math.min(info.output, 32_000);
  const temperature = body.temperature == null ? null : Number(body.temperature);
  const topP = body.top_p == null ? null : Number(body.top_p);
  const stop = Array.isArray(body.stop) ? body.stop.map(String) : typeof body.stop === "string" ? [body.stop] : null;

  const explicitSession = opts.explicitSession ?? null;
  const sessionKey =
    prior?.sessionKey ??
    (explicitSession
      ? `hdr:${hashKey("hdr", explicitSession).slice(0, 40)}`
      : conversationId
        ? `conv:${hashKey("conversation", conversationId).slice(0, 40)}`
        : `resp:${hashKey(
            "responses",
            opts.apiKey,
            requestedModel,
            instructions ?? "",
            firstUserText(converted.messages),
            body.prompt_cache_key ?? body.user ?? body.safety_identifier ?? "",
          ).slice(0, 40)}`);

  return {
    requestedModel,
    upstreamModel: resolved.upstream,
    modelInfo: info,
    messages,
    clientTools: tools,
    originalTools: original,
    customTools,
    injectedTools,
    toolChoice: convertToolChoice(body.tool_choice),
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
    inputItems: converted.items,
    originalInput: body.input,
    instructions,
    metadata: body.metadata ?? null,
    truncation: body.truncation === "auto" ? "auto" : "disabled",
    maxToolCalls: body.max_tool_calls == null ? null : Number(body.max_tool_calls),
    text,
    raw: body,
    prior,
  };
}

export function applyTruncation(plan: ResponsesPlan): ChatMessage[] {
  if (plan.truncation !== "auto") return plan.messages;
  const budget = Math.max(1024, plan.modelInfo.context - plan.maxTokens);
  return trimMessages(plan.messages, budget);
}

function baseResponse(plan: ResponsesPlan, id: string, createdAt: number, status: string): Record<string, unknown> {
  return {
    id,
    object: "response",
    created_at: createdAt,
    status,
    background: plan.background,
    error: null,
    incomplete_details: null,
    instructions: plan.instructions,
    max_output_tokens: plan.maxTokens,
    max_tool_calls: plan.maxToolCalls,
    model: plan.requestedModel,
    output: [],
    output_text: "",
    parallel_tool_calls: plan.parallelToolCalls,
    previous_response_id: plan.previousResponseId,
    prompt_cache_key: plan.raw.prompt_cache_key ?? null,
    prompt_cache_retention: null,
    reasoning: plan.raw.reasoning ?? null,
    safety_identifier: plan.raw.safety_identifier ?? null,
    service_tier: "default",
    store: plan.store,
    temperature: plan.temperature,
    text: plan.text,
    tool_choice: plan.toolChoice ?? "auto",
    tools: plan.originalTools,
    top_p: plan.topP,
    truncation: plan.truncation,
    usage: null,
    user: plan.raw.user ?? null,
    metadata: plan.metadata,
    conversation: plan.conversationId ? { id: plan.conversationId } : null,
    access_programs: null,
    completed_at: null,
    input_transformations: [],
    moderation: null,
    prompt_cache_diagnostics: null,
    tool_usage: null,
  };
}

export function createResponseEnvelope(
  plan: ResponsesPlan,
  id: string,
  status: "queued" | "in_progress" | "completed" | "cancelled" | "failed" | "incomplete",
  createdAt = Math.floor(Date.now() / 1000),
): Record<string, unknown> {
  return baseResponse(plan, id, createdAt, status);
}

export interface ResponseBuildInput {
  plan: ResponsesPlan;
  id: string;
  createdAt: number;
  text: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason: FinishReason;
  usage: TokenUsage;
  /** Streaming builds its output from the items it already emitted. */
  output?: unknown[];
}

function customToolInput(argumentsText: string): string {
  try {
    const parsed = JSON.parse(argumentsText);
    if (parsed && typeof parsed.input === "string") return parsed.input;
  } catch {
    // The model did not produce valid JSON; pass the raw input through.
  }
  return argumentsText;
}

export function buildOutputItems(input: ResponseBuildInput): unknown[] {
  const output: unknown[] = [];
  if (input.reasoning && input.plan.wantReasoning) {
    output.push({
      id: mintReasoningItemId(),
      type: "reasoning",
      summary: [{ type: "summary_text", text: input.reasoning }],
      status: "completed",
    });
  }
  if (input.text) {
    output.push({
      id: mintResponseItemId("msg"),
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: input.text, annotations: [] }],
      status: "completed",
    });
  }
  const acceptedCalls = input.toolCalls.filter((call) => !input.plan.injectedTools.has(call.name));
  for (const call of acceptedCalls.slice(0, input.plan.maxToolCalls ?? undefined)) {
    const custom = input.plan.customTools.has(call.name);
    if (custom) {
      output.push({
        id: mintResponseItemId("ctc"),
        type: "custom_tool_call",
        call_id: call.id,
        name: call.name,
        input: customToolInput(call.arguments),
        status: "completed",
      });
    } else {
      output.push({
        id: mintResponseItemId("fc"),
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: call.arguments || "{}",
        status: "completed",
      });
    }
  }
  return output;
}

export function buildResponse(input: ResponseBuildInput): Record<string, unknown> {
  const incomplete = input.finishReason === "length" || input.finishReason === "content_filter";
  const status = incomplete ? "incomplete" : "completed";
  const output = input.output ?? buildOutputItems(input);
  const outputText = output
    .filter((item: any) => item.type === "message")
    .flatMap((item: any) => item.content.map((c: any) => c.text))
    .join("");
  const usage =
    input.usage.inputTokens || input.usage.outputTokens
      ? input.usage
      : {
          ...EMPTY_USAGE,
          inputTokens: estimateChatTokens(input.plan.messages, input.plan.clientTools),
          outputTokens: estimateTokens(input.text) + estimateTokens(input.reasoning),
          totalTokens:
            estimateChatTokens(input.plan.messages, input.plan.clientTools) + estimateTokens(input.text) + estimateTokens(input.reasoning),
        };

  const response = baseResponse(input.plan, input.id, input.createdAt, status);
  response.output = output;
  response.output_text = outputText;
  response.usage = usageToOpenAI(usage);
  response.completed_at = status === "completed" ? Math.floor(Date.now() / 1000) : null;
  if (status === "incomplete") {
    response.incomplete_details = {
      reason: input.finishReason === "content_filter" ? "content_filter" : "max_output_tokens",
    };
  }
  return response;
}

interface ItemState {
  kind: "reasoning" | "message" | "function" | "custom";
  id: string;
  index: number;
  text: string;
  itemId: string;
  callId?: string;
  name?: string;
  closed: boolean;
}

export class ResponsesStream {
  private seq = 0;
  private readonly createdAt = Math.floor(Date.now() / 1000);
  private readonly items: ItemState[] = [];
  private text = "";
  private reasoning = "";
  private toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  private usage: TokenUsage = { ...EMPTY_USAGE };
  private finishReason: FinishReason = null;
  private openMessage: ItemState | null = null;
  private openReasoning: ItemState | null = null;
  private openTools = new Map<number, ItemState>();
  private started = false;
  private failed = false;

  constructor(
    private readonly plan: ResponsesPlan,
    private readonly id: string,
    private readonly writer: SseWriter,
  ) {}

  private emit(type: string, fields: Record<string, unknown>): void {
    this.writer.send({ type, sequence_number: this.seq++, ...fields }, type);
  }

  private snapshot(status: string, output: unknown[] = []): Record<string, unknown> {
    const snap = baseResponse(this.plan, this.id, this.createdAt, status);
    snap.output = output;
    snap.output_text = output
      .filter((i: any) => i.type === "message")
      .flatMap((i: any) => i.content.map((c: any) => c.text))
      .join("");
    return snap;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const snap = this.snapshot("in_progress");
    this.emit("response.created", { response: snap });
    this.emit("response.in_progress", { response: snap });
  }

  private closeMessage(): void {
    const item = this.openMessage;
    if (!item) return;
    item.closed = true;
    this.emit("response.output_text.done", {
      item_id: item.itemId,
      output_index: item.index,
      content_index: 0,
      text: item.text,
      logprobs: [],
    });
    this.emit("response.content_part.done", {
      item_id: item.itemId,
      output_index: item.index,
      content_index: 0,
      part: { type: "output_text", text: item.text, annotations: [] },
    });
    this.emit("response.output_item.done", {
      output_index: item.index,
      item: {
        id: item.itemId,
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: item.text, annotations: [] }],
        status: "completed",
      },
    });
    this.openMessage = null;
  }

  private closeReasoning(): void {
    const item = this.openReasoning;
    if (!item) return;
    item.closed = true;
    this.emit("response.reasoning_summary_text.done", {
      item_id: item.itemId,
      output_index: item.index,
      summary_index: 0,
      text: item.text,
    });
    this.emit("response.reasoning_summary_part.done", {
      item_id: item.itemId,
      output_index: item.index,
      summary_index: 0,
      part: { type: "summary_text", text: item.text },
    });
    this.emit("response.output_item.done", {
      output_index: item.index,
      item: {
        id: item.itemId,
        type: "reasoning",
        summary: [{ type: "summary_text", text: item.text }],
        status: "completed",
      },
    });
    this.openReasoning = null;
  }

  private closeTool(index: number): void {
    const item = this.openTools.get(index);
    if (!item || item.closed) return;
    item.closed = true;
    if (item.kind === "function") {
      this.emit("response.function_call_arguments.done", {
        item_id: item.itemId,
        output_index: item.index,
        arguments: item.text,
      });
      this.emit("response.output_item.done", {
        output_index: item.index,
        item: {
          id: item.itemId,
          type: "function_call",
          call_id: item.callId,
          name: item.name,
          arguments: item.text || "{}",
          status: "completed",
        },
      });
    } else {
      const input = customToolInput(item.text);
      if (input) {
        // Custom tool input is buffered because the upstream represents it as
        // JSON ({"input":"..."}); emitting the raw JSON deltas would make the
        // concatenated deltas disagree with the final `input`.
        this.emit("response.custom_tool_call_input.delta", {
          item_id: item.itemId,
          output_index: item.index,
          delta: input,
        });
      }
      this.emit("response.custom_tool_call_input.done", {
        item_id: item.itemId,
        output_index: item.index,
        input,
      });
      this.emit("response.output_item.done", {
        output_index: item.index,
        item: {
          id: item.itemId,
          type: "custom_tool_call",
          call_id: item.callId,
          name: item.name,
          input,
          status: "completed",
        },
      });
    }
    this.openTools.delete(index);
  }

  onEvent(ev: UpstreamEvent): void {
    if (this.failed) return;
    switch (ev.type) {
      case "reasoning": {
        if (!this.plan.wantReasoning) return;
        if (!this.openReasoning || this.openReasoning.closed) {
          this.closeMessage();
          const index = this.items.length;
          const item: ItemState = {
            kind: "reasoning",
            id: `reasoning-${index}`,
            index,
            text: "",
            itemId: mintReasoningItemId(),
            closed: false,
          };
          this.items.push(item);
          this.openReasoning = item;
          this.emit("response.output_item.added", {
            output_index: index,
            item: { id: item.itemId, type: "reasoning", summary: [], status: "in_progress" },
          });
          this.emit("response.reasoning_summary_part.added", {
            item_id: item.itemId,
            output_index: index,
            summary_index: 0,
            part: { type: "summary_text", text: "" },
          });
        }
        this.openReasoning.text += ev.text;
        this.reasoning += ev.text;
        this.emit("response.reasoning_summary_text.delta", {
          item_id: this.openReasoning.itemId,
          output_index: this.openReasoning.index,
          summary_index: 0,
          delta: ev.text,
        });
        return;
      }
      case "text": {
        this.closeReasoning();
        if (!this.openMessage || this.openMessage.closed) {
          const index = this.items.length;
          const item: ItemState = {
            kind: "message",
            id: `message-${index}`,
            index,
            text: "",
            itemId: mintResponseItemId("msg"),
            closed: false,
          };
          this.items.push(item);
          this.openMessage = item;
          this.emit("response.output_item.added", {
            output_index: index,
            item: { id: item.itemId, type: "message", role: "assistant", content: [], status: "in_progress" },
          });
          this.emit("response.content_part.added", {
            item_id: item.itemId,
            output_index: index,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          });
        }
        this.openMessage.text += ev.text;
        this.text += ev.text;
        this.emit("response.output_text.delta", {
          item_id: this.openMessage.itemId,
          output_index: this.openMessage.index,
          content_index: 0,
          delta: ev.text,
          logprobs: [],
        });
        return;
      }
      case "tool_start": {
        if (this.plan.injectedTools.has(ev.name)) return;
        this.closeReasoning();
        this.closeMessage();
        if ((this.plan.maxToolCalls ?? Infinity) <= this.toolCalls.length) return;
        const custom = this.plan.customTools.has(ev.name);
        const index = this.items.length;
        const item: ItemState = {
          kind: custom ? "custom" : "function",
          id: `tool-${index}`,
          index,
          text: "",
          itemId: mintResponseItemId(custom ? "ctc" : "fc"),
          callId: ev.id,
          name: ev.name,
          closed: false,
        };
        this.items.push(item);
        this.openTools.set(ev.index, item);
        this.toolCalls.push({ id: ev.id, name: ev.name, arguments: "" });
        this.emit("response.output_item.added", {
          output_index: index,
          item: custom
            ? { id: item.itemId, type: "custom_tool_call", call_id: ev.id, name: ev.name, input: "", status: "in_progress" }
            : {
                id: item.itemId,
                type: "function_call",
                call_id: ev.id,
                name: ev.name,
                arguments: "",
                status: "in_progress",
              },
        });
        return;
      }
      case "tool_args": {
        const item = this.openTools.get(ev.index);
        if (!item) return;
        item.text += ev.delta;
        const call = this.toolCalls.find((c) => c.id === item.callId);
        if (call) call.arguments += ev.delta;
        if (item.kind !== "custom") {
          this.emit("response.function_call_arguments.delta", {
            item_id: item.itemId,
            output_index: item.index,
            delta: ev.delta,
          });
        }
        return;
      }
      case "usage":
        this.usage = ev.usage;
        return;
      case "finish":
        this.finishReason = ev.reason;
        return;
      case "error":
        this.fail(ev.message);
        return;
      default:
        return;
    }
  }

  fail(message: string): void {
    if (this.failed) return;
    this.failed = true;
    this.closeReasoning();
    this.closeMessage();
    for (const index of [...this.openTools.keys()]) this.closeTool(index);
    const response = this.snapshot("failed");
    response.error = { code: "upstream_error", message };
    this.emit("response.failed", { response });
  }

  finish(): Record<string, unknown> {
    if (this.failed) return this.snapshot("failed");
    this.closeReasoning();
    this.closeMessage();
    for (const index of [...this.openTools.keys()]) this.closeTool(index);

    const input = {
      plan: this.plan,
      id: this.id,
      createdAt: this.createdAt,
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls,
      finishReason: this.finishReason,
      usage: this.usage,
      output: this.buildOutput(),
    };
    const response = buildResponse(input);
    const status = String(response.status);
    if (status === "incomplete") {
      this.emit("response.incomplete", { response });
    } else {
      this.emit("response.completed", { response });
    }
    return response;
  }

  getResponse(): Record<string, unknown> {
    return buildResponse({
      plan: this.plan,
      id: this.id,
      createdAt: this.createdAt,
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls,
      finishReason: this.finishReason,
      usage: this.usage,
      output: this.buildOutput(),
    });
  }

  /**
   * The final response is built from the items that were actually streamed.
   * Re-deriving the output from text/tool buffers loses ordering when text
   * appears after a tool call, and can leave `output_item.done` ids that are
   * absent from the completed response.
   */
  private buildOutput(): unknown[] {
    const output: unknown[] = [];
    for (const item of this.items) {
      if (item.kind === "reasoning") {
        output.push({
          id: item.itemId,
          type: "reasoning",
          summary: [{ type: "summary_text", text: item.text }],
          status: "completed",
        });
      } else if (item.kind === "message") {
        output.push({
          id: item.itemId,
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: item.text, annotations: [] }],
          status: "completed",
        });
      } else if (item.kind === "function") {
        output.push({
          id: item.itemId,
          type: "function_call",
          call_id: item.callId,
          name: item.name,
          arguments: item.text || "{}",
          status: "completed",
        });
      } else {
        output.push({
          id: item.itemId,
          type: "custom_tool_call",
          call_id: item.callId,
          name: item.name,
          input: customToolInput(item.text),
          status: "completed",
        });
      }
    }
    return output;
  }

  getResult(): {
    text: string;
    reasoning: string;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
    usage: TokenUsage;
    finishReason: FinishReason;
  } {
    return {
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls,
      usage: this.usage,
      finishReason: this.finishReason,
    };
  }
}
