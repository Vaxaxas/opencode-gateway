import type { Config } from "../config.ts";
import type { ModelInfo, ModelRegistry } from "../models.ts";
import type { ChatMessage, ChatTool } from "../upstream/types.ts";
import { badRequest, unsupported } from "../util/errors.ts";
import { mintToolUseId } from "../util/ids.ts";
import { resolveEffectiveTools, resolveEnvHintForMessages, type RequestEnvHint } from "../identity.ts";
import {
  asRecord,
  decodeBase64Text,
  deriveSessionKey,
  ensureJsonArguments,
  extractToolOutput,
  firstUserText,
  hasImageContent,
  normalizeImagePart,
  tenantIdForApiKey,
} from "./common.ts";

export interface AnthropicPlan {
  requestedModel: string;
  upstreamModel: string;
  modelInfo: ModelInfo;
  messages: ChatMessage[];
  system: string | null;
  clientTools: ChatTool[];
  effectiveTools?: ChatTool[];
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
  envHint?: RequestEnvHint;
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

function imageBlock(source: Record<string, any>, index: number, blockIndex: number): Record<string, unknown> {
  const param = `messages[${index}].content[${blockIndex}]`;
  if (source.type === "base64") {
    return normalizeImagePart({ mediaType: source.media_type, data: source.data, param });
  }
  if (source.type === "url") {
    return normalizeImagePart({ url: source.url, param });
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
    "PDF and binary documents are not supported by this gateway; extract the text client-side",
    `messages[${index}].content`,
  );
}

function convertMessages(rawMessages: unknown): ChatMessage[] {
  if (!Array.isArray(rawMessages)) throw badRequest("messages must be an array", "messages");
  const out: ChatMessage[] = [];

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
    const assistantTexts: string[] = [];
    const assistantCalls: NonNullable<ChatMessage["tool_calls"]> = [];
    for (let j = 0; j < msg.content.length; j++) {
      const block = asRecord(msg.content[j]);
      if (!block) continue;
      switch (block.type) {
        case "text":
          if (typeof block.text === "string") {
            if (role === "assistant") {
              if (block.text) assistantTexts.push(block.text);
            } else {
              parts.push({ type: "text", text: block.text });
            }
          }
          break;
        case "image":
          if (role !== "user") {
            assistantTexts.push("[image]");
          } else {
            parts.push(imageBlock(asRecord(block.source) ?? {}, i, j));
          }
          break;
        case "document": {
          const doc = documentText(block, i);
          if (doc) {
            if (role === "assistant") assistantTexts.push(doc);
            else parts.push({ type: "text", text: doc });
          }
          break;
        }
        case "tool_use": {
          const id = String(block.id ?? mintToolUseId());
          const name = String(block.name ?? "");
          const args = ensureJsonArguments(JSON.stringify(block.input ?? {}));
          assistantCalls.push({ id, type: "function", function: { name, arguments: args } });
          break;
        }
        case "tool_result": {
          const { text: toolText, images } = extractToolOutput(block.content);
          const prefix = block.is_error ? "Error: " : "";
          out.push({
            role: "tool",
            tool_call_id: String(block.tool_use_id ?? ""),
            content: prefix + toolText,
          });
          if (images.length > 0) {
            if (parts.length === 0) {
              parts.push({ type: "text", text: "Image(s) returned by tool call:" });
            }
            parts.push(...images);
          }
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
          if (typeof block.text === "string" && block.text) {
            if (role === "assistant") assistantTexts.push(block.text);
            else parts.push({ type: "text", text: block.text });
          }
          break;
      }
    }

    if (role === "assistant") {
      const joinedText = assistantTexts.join("\n");
      if (assistantCalls.length > 0) {
        // Keep all text and tool_calls in one assistant message so following
        // tool_result messages remain strictly adjacent to assistant(tool_calls).
        out.push({
          role: "assistant",
          content: joinedText || null,
          tool_calls: assistantCalls,
        });
      } else if (joinedText) {
        out.push({ role: "assistant", content: joinedText });
      }
    } else if (parts.length > 0) {
      out.push({ role, content: parts });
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
  envHint?: RequestEnvHint;
}

export function prepareMessages(body: Record<string, any>, opts: PrepareMessagesOptions): AnthropicPlan {
  const requestedModel = String(body.model ?? opts.cfg.defaultModel);
  const resolved = opts.registry.resolve(requestedModel);
  const info = resolved.info;

  const maxTokensRaw = Number(body.max_tokens);
  if (!Number.isFinite(maxTokensRaw) || maxTokensRaw <= 0) {
    throw badRequest("max_tokens is required and must be greater than 0", "max_tokens");
  }
  const requestedMaxTokens = Math.floor(maxTokensRaw);
  const maxTokens = Math.min(requestedMaxTokens, info.output);

  const system = body.system == null ? null : textBlocks(body.system);
  const messages = convertMessages(body.messages);
  if (messages.length === 0) throw badRequest("messages must not be empty", "messages");
  if (!info.vision && hasImageContent(messages)) {
    throw unsupported(`Model '${requestedModel}' does not support image inputs`, "messages");
  }

  const { tools, original } = convertTools(body.tools);
  const envMessages: ChatMessage[] = system ? [{ role: "system", content: system }, ...messages] : messages;
  const resolvedEnvHint = resolveEnvHintForMessages(envMessages, opts.cfg, opts.envHint);
  const effective = resolveEffectiveTools(tools, opts.cfg, resolvedEnvHint);
  const injectedTools = effective.injected;
  const thinking = thinkingConfig(body);
  // Validate against the client's requested max_tokens BEFORE clamping to the
  // upstream model output cap so valid extended-thinking requests (e.g.
  // max_tokens=64000, budget_tokens=32000) and count_tokens are not rejected.
  if (thinking.want && thinking.budget != null && thinking.budget >= requestedMaxTokens) {
    throw badRequest("thinking.budget_tokens must be less than max_tokens", "thinking.budget_tokens");
  }
  const thinkingBudget =
    thinking.budget != null
      ? Math.min(thinking.budget, Math.max(1, maxTokens - 1))
      : null;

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

  const tenantId = opts.cfg.apiKeys.length > 1 ? tenantIdForApiKey(opts.apiKey) : null;
  const sessionKey = deriveSessionKey({
    kind: "messages",
    explicitSession: opts.explicitSession,
    tenantId,
    apiKey: opts.apiKey,
    model: requestedModel,
    systemOrInstructions: system,
    firstUser: firstUserText(messages),
    clientSeed: body.metadata?.user_id ?? "",
  });

  const temperature = body.temperature == null ? null : Number(body.temperature);
  const topP = body.top_p == null ? null : Number(body.top_p);

  return {
    requestedModel,
    upstreamModel: resolved.upstream,
    modelInfo: info,
    messages,
    system,
    clientTools: tools,
    effectiveTools: effective.tools,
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
    thinkingBudget,
    stream: body.stream === true,
    sessionKey,
    metadata: body.metadata ?? null,
    raw: body,
    signatureSeed: `sig:${sessionKey}`,
    envHint: resolvedEnvHint,
  };
}
