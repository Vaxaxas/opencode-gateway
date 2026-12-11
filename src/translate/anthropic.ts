import type { Config } from "../config.ts";
import type { ModelInfo, ModelRegistry } from "../models.ts";
import type { ChatMessage, ChatTool, FinishReason, TokenUsage, UpstreamEvent } from "../upstream/types.ts";
import { EMPTY_USAGE } from "../upstream/types.ts";
import type { SseWriter } from "../util/sse.ts";
import { badRequest, unsupported } from "../util/errors.ts";
import { hashKey, mintAnthropicMessageId, mintToolUseId } from "../util/ids.ts";
import { signThinking } from "../util/ids.ts";
import { CORE_TOOL_NAMES } from "../identity.ts";
import {
  decodeBase64Text,
  ensureJsonArguments,
  estimateChatTokens,
  estimateTokens,
  firstUserText,
  toolOutputText,
  usageToAnthropic,
} from "./common.ts";

export interface AnthropicPlan {
  requestedModel: string;
  upstreamModel: string;
  modelInfo: ModelInfo;
  messages: ChatMessage[];
  system: string | null;
  clientTools: ChatTool[];
  originalTools: unknown[];
  injectedTools: Set<string>;
  toolChoice: unknown;
  parallelToolCalls: boolean;
  maxTokens: number;
  temperature: number | null;
  topP: number | null;
  stopSequences: string[] | null;
  responseFormat: Record<string, unknown> | null;
  reasoningEffort: string | null;
  wantThinking: boolean;
  thinkingBudget: number | null;
  stream: boolean;
  sessionKey: string;
  metadata: Record<string, unknown> | null;
  raw: Record<string, any>;
  signatureSeed: string;
}

function asRecord(v: unknown): Record<string, any> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null;
}

function textBlocks(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((block) => {
      const b = asRecord(block);
      if (!b) return "";
      return typeof b.text === "string" ? b.text : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function imageBlock(source: Record<string, any>, index: number): Record<string, unknown> {
  if (source.type === "base64") {
    return {
      type: "image_url",
      image_url: { url: `data:${source.media_type ?? "image/png"};base64,${source.data ?? ""}` },
    };
  }
  if (source.type === "url" && typeof source.url === "string") {
    return { type: "image_url", image_url: { url: source.url } };
  }
  throw unsupported(`Unsupported image source type '${String(source.type)}'`, `messages[${index}]`);
}

function documentText(block: Record<string, any>, index: number): string {
  const source = asRecord(block.source) ?? {};
  if (source.type === "text" && typeof source.data === "string") {
    const text = source.media_type === "application/pdf" ? "" : source.data;
    if (text) return `[Document: ${block.title ?? "document"}]\n${text}`;
  }
  if (source.type === "content" && Array.isArray(source.content)) {
    return textBlocks(source.content);
  }
  if (source.type === "url" && typeof source.url === "string") {
    return `[Document: ${block.title ?? source.url}] ${source.url}`;
  }
  if (source.type === "base64" && source.media_type?.startsWith("text/")) {
    return `[Document: ${block.title ?? "document"}]\n${decodeBase64Text(source.data ?? "")}`;
  }
  throw unsupported(
    "PDF and binary documents are not supported by the text-only free models; extract the text client-side",
    `messages[${index}].content`,
  );
}

function convertMessages(rawMessages: unknown): ChatMessage[] {
  if (!Array.isArray(rawMessages)) throw badRequest("messages must be an array", "messages");
  const out: ChatMessage[] = [];

  const pushAssistantTool = (call: { id: string; name: string; args: string }, text: string) => {
    const last = out.at(-1);
    const toolCall = { id: call.id, type: "function" as const, function: { name: call.name, arguments: call.args } };
    if (last && last.role === "assistant" && last.tool_calls?.length) {
      if (text && !last.content) last.content = text;
      last.tool_calls.push(toolCall);
    } else {
      out.push({
        role: "assistant",
        content: text || null,
        tool_calls: [toolCall],
      });
    }
  };

  for (let i = 0; i < rawMessages.length; i++) {
    const raw = rawMessages[i];
    const msg = asRecord(raw);
    if (!msg) throw badRequest(`messages[${i}] must be an object`, `messages[${i}]`);
    const role = String(msg.role ?? "");
    if (role !== "user" && role !== "assistant") {
      throw badRequest(`messages[${i}].role must be 'user' or 'assistant'`, `messages[${i}].role`);
    }

    if (typeof msg.content === "string") {
      out.push({ role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) {
      throw badRequest(`messages[${i}].content must be a string or array`, `messages[${i}].content`);
    }

    const parts: Array<Record<string, unknown>> = [];
    let text = "";
    for (let j = 0; j < msg.content.length; j++) {
      const block = asRecord(msg.content[j]);
      if (!block) continue;
      switch (block.type) {
        case "text":
          if (typeof block.text === "string") {
            text += block.text;
            parts.push({ type: "text", text: block.text });
          }
          break;
        case "image":
          parts.push(imageBlock(asRecord(block.source) ?? {}, i));
          break;
        case "document":
          text += documentText(block, i);
          break;
        case "tool_use": {
          const id = String(block.id ?? mintToolUseId());
          const name = String(block.name ?? "");
          const args = ensureJsonArguments(JSON.stringify(block.input ?? {}));
          pushAssistantTool({ id, name, args }, text);
          text = "";
          parts.length = 0;
          break;
        }
        case "tool_result": {
          const content = toolOutputText(block.content);
          const prefix = block.is_error ? "Error: " : "";
          out.push({
            role: "tool",
            tool_call_id: String(block.tool_use_id ?? ""),
            content: prefix + content,
          });
          break;
        }
        case "thinking":
        case "redacted_thinking":
          // Reasoning cannot be signed by the upstream. It is not replayed.
          break;
        case "server_tool_use":
        case "web_search_tool_result":
        case "web_fetch_tool_result":
        case "code_execution_tool_result":
        case "bash_code_execution_tool_result":
        case "text_editor_code_execution_tool_result":
        case "container_upload":
          throw unsupported(
            `Anthropic server tool block '${block.type}' has no equivalent in the free upstream`,
            `messages[${i}].content[${j}]`,
          );
        default:
          if (typeof block.text === "string") {
            text += block.text;
            parts.push({ type: "text", text: block.text });
          }
          break;
      }
    }

    if (parts.length > 0) {
      out.push({ role, content: parts });
    } else if (text) {
      out.push({ role, content: text });
    }
  }

  return out;
}

function convertTools(rawTools: unknown): { tools: ChatTool[]; original: unknown[] } {
  const tools: ChatTool[] = [];
  const original: unknown[] = [];
  if (!Array.isArray(rawTools)) return { tools, original };
  for (let i = 0; i < rawTools.length; i++) {
    const t = asRecord(rawTools[i]);
    if (!t) continue;
    original.push(t);
    if (t.type && t.type !== "custom") {
      throw unsupported(
        `Anthropic server tool '${String(t.type)}' is not available: the free upstream has no server-side tool runtime`,
        `tools[${i}]`,
      );
    }
    const name = String(t.name ?? "");
    if (!name) throw badRequest(`tools[${i}] is missing a name`, `tools[${i}].name`);
    tools.push({
      type: "function",
      function: {
        name,
        ...(t.description ? { description: String(t.description) } : {}),
        parameters: (t.input_schema as Record<string, unknown>) ?? { type: "object", properties: {} },
      },
    });
  }
  return { tools, original };
}

function convertToolChoice(choice: unknown): unknown {
  if (choice == null) return undefined;
  const c = asRecord(choice);
  if (!c) return undefined;
  if (c.type === "auto") return "auto";
  if (c.type === "any") return "required";
  if (c.type === "none") return "none";
  if (c.type === "tool") {
    const name = String(c.name ?? "");
    if (!name) throw badRequest("tool_choice.name is required", "tool_choice");
    return { type: "function", function: { name } };
  }
  throw unsupported(`tool_choice type '${c.type}' is not supported`, "tool_choice");
}

function thinkingConfig(body: Record<string, any>): { effort: string | null; want: boolean; budget: number | null } {
  const t = asRecord(body.thinking);
  if (!t || t.type === "disabled") return { effort: null, want: false, budget: null };
  if (t.type !== "enabled" && t.type !== "adaptive") {
    return { effort: null, want: false, budget: null };
  }
  const budget = Number(t.budget_tokens ?? 0) || null;
  const effort = budget == null ? "medium" : budget <= 2048 ? "low" : budget <= 8192 ? "medium" : "high";
  return { effort, want: true, budget };
}

function outputFormat(body: Record<string, any>): Record<string, unknown> | null {
  const oc = asRecord(body.output_config);
  const fmt = asRecord(oc?.format);
  if (!fmt) return null;
  if (fmt.type === "json_schema") {
    return {
      type: "json_schema",
      json_schema: {
        name: String(fmt.name ?? "response"),
        schema: fmt.schema ?? { type: "object" },
        ...(fmt.strict !== undefined ? { strict: !!fmt.strict } : {}),
      },
    };
  }
  if (fmt.type === "json_object") return { type: "json_object" };
  return null;
}

export interface PrepareMessagesOptions {
  cfg: Config;
  registry: ModelRegistry;
  apiKey: string;
  explicitSession?: string | null;
}

export function prepareMessages(body: Record<string, any>, opts: PrepareMessagesOptions): AnthropicPlan {
  const requestedModel = String(body.model ?? opts.cfg.defaultModel);
  const resolved = opts.registry.resolve(requestedModel);
  const info = resolved.info;

  const maxTokensRaw = Number(body.max_tokens);
  if (!Number.isFinite(maxTokensRaw) || maxTokensRaw <= 0) {
    throw badRequest("max_tokens is required and must be greater than 0", "max_tokens");
  }
  const maxTokens = Math.min(Math.floor(maxTokensRaw), info.output);

  const system = body.system == null ? null : textBlocks(body.system);
  const messages = convertMessages(body.messages);
  if (messages.length === 0) throw badRequest("messages must not be empty", "messages");

  const { tools, original } = convertTools(body.tools);
  const clientToolNames = new Set(tools.map((t) => t.function.name));
  const injectedTools = new Set(
    opts.cfg.injectCoreTools ? [...CORE_TOOL_NAMES].filter((name) => !clientToolNames.has(name)) : [],
  );
  const thinking = thinkingConfig(body);
  if (thinking.want && thinking.budget != null && thinking.budget >= maxTokens) {
    throw badRequest("thinking.budget_tokens must be less than max_tokens", "thinking.budget_tokens");
  }

  let responseFormat = outputFormat(body);
  if (!responseFormat && body.output_config?.format?.type === "text") responseFormat = null;

  const stopSequences = Array.isArray(body.stop_sequences)
    ? body.stop_sequences.map(String).slice(0, 4)
    : null;

  if (body.container || body.mcp_servers || body.context_management) {
    throw unsupported(
      "container, mcp_servers and context_management require Anthropic server-side state that the free upstream does not have",
      body.container ? "container" : body.mcp_servers ? "mcp_servers" : "context_management",
    );
  }

  const sessionKey = opts.explicitSession
    ? `hdr:${hashKey("hdr", opts.explicitSession).slice(0, 40)}`
    : `msg:${hashKey(
        "messages",
        opts.apiKey,
        requestedModel,
        system ?? "",
        firstUserText(messages),
        body.metadata?.user_id ?? "",
      ).slice(0, 40)}`;

  const temperature = body.temperature == null ? null : Number(body.temperature);
  const topP = body.top_p == null ? null : Number(body.top_p);

  return {
    requestedModel,
    upstreamModel: resolved.upstream,
    modelInfo: info,
    messages,
    system,
    clientTools: tools,
    originalTools: original,
    injectedTools,
    toolChoice: convertToolChoice(body.tool_choice),
    parallelToolCalls: !body.tool_choice?.disable_parallel_tool_use,
    maxTokens,
    temperature: temperature != null && Number.isFinite(temperature) ? temperature : null,
    topP: topP != null && Number.isFinite(topP) ? topP : null,
    stopSequences: stopSequences && stopSequences.length > 0 ? stopSequences : null,
    responseFormat,
    reasoningEffort: thinking.effort,
    wantThinking: thinking.want,
    thinkingBudget: thinking.budget,
    stream: body.stream === true,
    sessionKey,
    metadata: body.metadata ?? null,
    raw: body,
    signatureSeed: `sig:${sessionKey}`,
  };
}

export interface AnthropicBuildInput {
  plan: AnthropicPlan;
  text: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason: FinishReason;
  usage: TokenUsage;
  id: string;
}

function stopReason(input: AnthropicBuildInput): string {
  const accepted = input.toolCalls.filter((c) => !input.plan.injectedTools.has(c.name));
  if (accepted.length > 0) return "tool_use";
  if (input.finishReason === "length") return "max_tokens";
  if (input.finishReason === "content_filter") return "refusal";
  return "end_turn";
}

export function buildAnthropicMessage(input: AnthropicBuildInput): Record<string, unknown> {
  const content: unknown[] = [];
  if (input.reasoning && input.plan.wantThinking) {
    content.push({
      type: "thinking",
      thinking: input.reasoning,
      signature: signThinking(input.reasoning, input.plan.signatureSeed),
    });
  }
  if (input.text) content.push({ type: "text", text: input.text });
  for (const call of input.toolCalls.filter((c) => !input.plan.injectedTools.has(c.name))) {
    let parsed: unknown = {};
    try {
      parsed = JSON.parse(call.arguments || "{}");
    } catch {
      parsed = { input: call.arguments };
    }
    const toolId = call.id.startsWith("toolu_") ? call.id : mintToolUseId();
    content.push({ type: "tool_use", id: toolId, name: call.name, input: parsed });
  }
  if (content.length === 0) content.push({ type: "text", text: "" });

  const usage =
    input.usage.inputTokens || input.usage.outputTokens
      ? input.usage
      : {
          ...EMPTY_USAGE,
          inputTokens: estimateChatTokens(input.plan.messages, input.plan.clientTools) + estimateTokens(input.plan.system ?? ""),
          outputTokens: estimateTokens(input.text) + estimateTokens(input.reasoning),
          totalTokens: 0,
        };

  return {
    id: input.id,
    type: "message",
    role: "assistant",
    model: input.plan.requestedModel,
    content,
    stop_reason: stopReason(input),
    stop_sequence: null,
    stop_details: null,
    container: null,
    diagnostics: null,
    usage: usageToAnthropic(usage),
  };
}

interface BlockState {
  index: number;
  kind: "thinking" | "text";
  text: string;
  closed: boolean;
}

interface ToolState {
  id: string;
  name: string;
  args: string;
  call: { id: string; name: string; arguments: string };
}

export class AnthropicStream {
  private seq = 0;
  private readonly id = mintAnthropicMessageId();
  private blocks: BlockState[] = [];
  private open: BlockState | null = null;
  private tools = new Map<number, ToolState>();
  private text = "";
  private reasoning = "";
  private toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  private usage: TokenUsage = { ...EMPTY_USAGE };
  private finishReason: FinishReason = null;
  private started = false;
  private failed = false;

  constructor(
    private readonly plan: AnthropicPlan,
    private readonly writer: SseWriter,
  ) {}

  private emit(data: Record<string, unknown>): void {
    this.writer.send(data, String(data.type ?? "message"));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const inputTokens =
      estimateChatTokens(this.plan.messages, this.plan.clientTools) + estimateTokens(this.plan.system ?? "");
    this.emit({
      type: "message_start",
      message: {
        id: this.id,
        type: "message",
        role: "assistant",
        model: this.plan.requestedModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        stop_details: null,
        container: null,
        diagnostics: null,
        usage: {
          input_tokens: inputTokens,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation: null,
          inference_geo: null,
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    });
  }

  private startBlock(kind: BlockState["kind"]): BlockState {
    this.closeBlock();
    const block: BlockState = {
      index: this.blocks.length,
      kind,
      text: "",
      closed: false,
    };
    this.blocks.push(block);
    this.open = block;
    const content_block =
      kind === "thinking"
        ? { type: "thinking", thinking: "", signature: "" }
        : { type: "text", text: "" };
    this.emit({ type: "content_block_start", index: block.index, content_block });
    return block;
  }

  private closeBlock(): void {
    const block = this.open;
    if (!block || block.closed) return;
    block.closed = true;
    if (block.kind === "thinking") {
      this.emit({
        type: "content_block_delta",
        index: block.index,
        delta: { type: "signature_delta", signature: signThinking(block.text, this.plan.signatureSeed) },
      });
    }
    this.emit({ type: "content_block_stop", index: block.index });
    this.open = null;
  }

  /**
   * Anthropic content blocks are sequential and cannot interleave. OpenAI
   * streams parallel tool calls as interleaved argument deltas, so buffer each
   * tool by its upstream index and emit all tool blocks after text at finish.
   */
  private emitToolBlocks(): void {
    let index = this.blocks.length;
    for (const tool of this.tools.values()) {
      this.emit({
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
      });
      this.emit({
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: ensureJsonArguments(tool.args) },
      });
      this.emit({ type: "content_block_stop", index });
      index++;
    }
  }

  onEvent(ev: UpstreamEvent): void {
    if (this.failed) return;
    switch (ev.type) {
      case "reasoning": {
        if (!this.plan.wantThinking) return;
        if (!this.open || this.open.kind !== "thinking") this.startBlock("thinking");
        this.open!.text += ev.text;
        this.reasoning += ev.text;
        this.emit({
          type: "content_block_delta",
          index: this.open!.index,
          delta: { type: "thinking_delta", thinking: ev.text },
        });
        return;
      }
      case "text": {
        if (!this.open || this.open.kind !== "text") this.startBlock("text");
        this.open!.text += ev.text;
        this.text += ev.text;
        this.emit({
          type: "content_block_delta",
          index: this.open!.index,
          delta: { type: "text_delta", text: ev.text },
        });
        return;
      }
      case "tool_start": {
        if (this.plan.injectedTools.has(ev.name)) return;
        this.closeBlock();
        const id = mintToolUseId();
        const call = { id, name: ev.name, arguments: "" };
        this.tools.set(ev.index, { id, name: ev.name, args: "", call });
        this.toolCalls.push(call);
        return;
      }
      case "tool_args": {
        const tool = this.tools.get(ev.index);
        if (!tool) return;
        tool.args += ev.delta;
        tool.call.arguments += ev.delta;
        return;
      }
      case "tool_end":
        // Tool blocks are emitted at finish so parallel calls stay sequential.
        return;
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
    this.writer.send({ type: "error", error: { type: "api_error", message } }, "error");
  }

  finish(): Record<string, unknown> {
    if (this.failed) return {};
    this.closeBlock();
    this.emitToolBlocks();
    const input = {
      plan: this.plan,
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls,
      finishReason: this.finishReason,
      usage: this.usage,
      id: this.id,
    };
    const message = buildAnthropicMessage(input);
    const outputTokens =
      this.usage.outputTokens ||
      estimateTokens(this.text) + estimateTokens(this.reasoning) +
        this.toolCalls.reduce((n, c) => n + estimateTokens(c.arguments), 0);

    this.emit({
      type: "message_delta",
      delta: {
        stop_reason: message.stop_reason,
        stop_sequence: null,
        stop_details: null,
        container: null,
      },
      usage: {
        input_tokens:
          this.usage.inputTokens ||
          estimateChatTokens(this.plan.messages, this.plan.clientTools) +
            estimateTokens(this.plan.system ?? ""),
        output_tokens: outputTokens,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: this.usage.cachedTokens,
        cache_creation: null,
        inference_geo: null,
        output_tokens_details: { reasoning_tokens: this.usage.reasoningTokens },
      },
    });
    this.emit({ type: "message_stop" });
    return message;
  }

  getMessage(): Record<string, unknown> {
    return buildAnthropicMessage({
      plan: this.plan,
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls,
      finishReason: this.finishReason,
      usage: this.usage,
      id: this.id,
    });
  }
}
