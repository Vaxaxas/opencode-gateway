import type { Config } from "../config.ts";
import { resolveModelReasoningEffort, type ModelInfo, type ModelRegistry } from "../models.ts";
import type { ChatMessage, ChatTool } from "../upstream/types.ts";
import { badRequest, unsupported } from "../util/errors.ts";
import { mintToolUseId } from "../util/ids.ts";
import {
  buildToolAliasMap,
  resolveEffectiveTools,
  resolveEnvHintForMessages,
  type RequestEnvHint,
  type ToolAliasMap,
} from "../identity.ts";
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
  toolAliases?: ToolAliasMap;
  toolChoice: unknown;
  parallelToolCalls: boolean;
  maxTokens: number;
  temperature: number | null;
  topP: number | null;
  stopSequences: string[] | null;
  responseFormat: Record<string, unknown> | null;
  reasoningEffort: string | null;
  wantThinking: boolean;
  thinkingDisplay: "summarized" | "omitted";
  thinkingBudget: number | null;
  stream: boolean;
  sessionKey: string;
  metadata: Record<string, unknown> | null;
  raw: Record<string, any>;
  signatureSeed: string;
  envHint?: RequestEnvHint;
}

function parseTopLevelSystem(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value.length > 0 ? value : null;
  if (!Array.isArray(value)) {
    throw badRequest("system must be a string or an array of text blocks", "system");
  }
  const parts: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const b = asRecord(value[i]);
    if (!b) throw badRequest(`system[${i}] must be an object`, `system[${i}]`);
    if (b.type !== "text") {
      throw badRequest(`system[${i}].type must be 'text'`, `system[${i}].type`);
    }
    if (typeof b.text !== "string" || b.text.length === 0) {
      throw badRequest(`system[${i}].text must be a non-empty string`, `system[${i}].text`);
    }
    parts.push(b.text);
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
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

function searchResultText(block: Record<string, any>): string {
  const title = typeof block.title === "string" ? block.title : "";
  const source = typeof block.source === "string" ? block.source : "";
  const header =
    title && source
      ? `[Search Result: ${title} (${source})]`
      : title || source
        ? `[Search Result: ${title || source}]`
        : "[Search Result]";
  const body = textBlocks(block.content);
  return body ? `${header}\n${body}` : header;
}

function parseEffort(raw: unknown, param: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw badRequest(`${param} must be 'low', 'medium', 'high', 'xhigh', or 'max'`, param);
  }
  switch (raw) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return raw;
    default:
      throw badRequest(`${param} must be 'low', 'medium', 'high', 'xhigh', or 'max' (got '${raw}')`, param);
  }
}

function convertClientBuiltinTool(t: Record<string, any>): ChatTool | null {
  const type = String(t.type ?? "");
  const strictField = typeof t.strict === "boolean" ? { strict: t.strict } : {};
  if (type === "bash_20250124") {
    return {
      type: "function",
      function: {
        name: String(t.name || "bash"),
        description: "Run commands in a bash shell.",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "The bash command to run." },
            restart: { type: "boolean", description: "Restart the bash session before running." },
          },
          required: ["command"],
        },
        ...strictField,
      },
    };
  }
  if (type === "text_editor_20250124" || type === "text_editor_20250429" || type === "text_editor_20250728") {
    const isLegacy = type === "text_editor_20250124";
    const defaultName = isLegacy ? "str_replace_editor" : "str_replace_based_edit_tool";
    const commands = isLegacy
      ? ["view", "create", "str_replace", "insert", "undo_edit"]
      : ["view", "create", "str_replace", "insert"];
    const maxCharsNote =
      typeof t.max_characters === "number" && Number.isFinite(t.max_characters) && t.max_characters > 0
        ? ` View output is truncated to ${Math.floor(t.max_characters)} characters.`
        : "";
    return {
      type: "function",
      function: {
        name: String(t.name || defaultName),
        description: `View, create, and edit text files.${maxCharsNote}`,
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", enum: commands },
            path: { type: "string" },
            file_text: { type: "string" },
            insert_line: { type: "integer" },
            new_str: { type: "string" },
            old_str: { type: "string" },
            view_range: { type: "array", items: { type: "integer" } },
          },
          required: ["command", "path"],
        },
        ...strictField,
      },
    };
  }
  if (type === "memory_20250818") {
    return {
      type: "function",
      function: {
        name: String(t.name || "memory"),
        description: "View, create, edit, delete, or rename files in the client memory directory.",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", enum: ["view", "create", "str_replace", "insert", "delete", "rename"] },
            path: { type: "string" },
            file_text: { type: "string" },
            insert_line: { type: "integer" },
            insert_text: { type: "string" },
            old_str: { type: "string" },
            new_str: { type: "string" },
            old_path: { type: "string" },
            new_path: { type: "string" },
            view_range: { type: "array", items: { type: "integer" } },
          },
          required: ["command"],
        },
        ...strictField,
      },
    };
  }
  return null;
}

function convertToolDefinition(t: Record<string, any>, param: string, allowIgnoreServer = false): ChatTool | null {
  if (t.type && t.type !== "custom") {
    const builtin = convertClientBuiltinTool(t);
    if (builtin) return builtin;
    if (allowIgnoreServer) return null;
    throw unsupported(
      `Anthropic server tool '${String(t.type)}' is not available: the free upstream has no server-side tool runtime`,
      param,
    );
  }
  const name = String(t.name ?? "");
  if (!name) {
    if (allowIgnoreServer) return null;
    throw badRequest(`${param} is missing a name`, `${param}.name`);
  }
  return {
    type: "function",
    function: {
      name,
      ...(t.description ? { description: String(t.description) } : {}),
      parameters: (t.input_schema as Record<string, unknown>) ?? { type: "object", properties: {} },
      ...(typeof t.strict === "boolean" ? { strict: t.strict } : {}),
    },
  };
}

interface ConvertedMessagesResult {
  messages: ChatMessage[];
  addedTools: Map<string, ChatTool>;
  removedTools: Set<string>;
  effortOverride: string | null;
}

interface SystemParseState {
  addedTools: Map<string, ChatTool>;
  removedTools: Set<string>;
  effortOverride: string | null;
  pushSystem: (content: string) => void;
}

function parseSystemMessage(
  msg: Record<string, any>,
  index: number,
  rawMessages: unknown[],
  state: SystemParseState,
): void {
  const param = `messages[${index}]`;
  if (msg.clear_at !== undefined && msg.clear_at !== null && msg.clear_at !== "never" && msg.clear_at !== "next_user_message") {
    throw badRequest(`${param}.clear_at must be 'next_user_message' or 'never'`, `${param}.clear_at`);
  }

  let hasOutputConfigField = false;
  if (msg.output_config !== undefined && msg.output_config !== null) {
    const oc = asRecord(msg.output_config);
    if (!oc) throw badRequest(`${param}.output_config must be an object`, `${param}.output_config`);
    if ("effort" in oc) {
      hasOutputConfigField = true;
      state.effortOverride = parseEffort(oc.effort, `${param}.output_config.effort`);
    }
  }

  const cleared =
    msg.clear_at === "next_user_message" &&
    rawMessages.slice(index + 1).some((later) => asRecord(later)?.role === "user");

  if (msg.content === undefined || msg.content === null) {
    if (!hasOutputConfigField) {
      throw badRequest(`${param} with role 'system' must include content or output_config`, `${param}.content`);
    }
    return;
  }
  if (typeof msg.content === "string") {
    if (msg.content.length === 0 && !hasOutputConfigField) {
      throw badRequest(`${param}.content must be a non-empty string`, `${param}.content`);
    }
    if (!cleared && msg.content.length > 0) state.pushSystem(msg.content);
    return;
  }
  if (!Array.isArray(msg.content)) {
    throw badRequest(`${param}.content must be a string or array`, `${param}.content`);
  }
  if (msg.content.length === 0 && !hasOutputConfigField) {
    throw badRequest(`${param}.content must not be empty`, `${param}.content`);
  }

  const sysTexts: string[] = [];
  for (let j = 0; j < msg.content.length; j++) {
    const blockParam = `${param}.content[${j}]`;
    const block = asRecord(msg.content[j]);
    if (!block) throw badRequest(`${blockParam} must be an object`, blockParam);
    switch (block.type) {
      case "text":
        if (typeof block.text !== "string" || block.text.length === 0) {
          throw badRequest(`${blockParam}.text must be a non-empty string`, `${blockParam}.text`);
        }
        if (!cleared) sysTexts.push(block.text);
        break;
      case "tool_addition": {
        const toolRef = asRecord(block.tool);
        if (!toolRef) throw badRequest(`${blockParam}.tool must be an object`, `${blockParam}.tool`);
        if (toolRef.type === "tool_definition") {
          const def = asRecord(toolRef.definition);
          if (!def) throw badRequest(`${blockParam}.tool.definition must be an object`, `${blockParam}.tool.definition`);
          const converted = convertToolDefinition(def, `${blockParam}.tool.definition`, true);
          if (converted) {
            state.removedTools.delete(converted.function.name);
            state.addedTools.set(converted.function.name, converted);
          }
        } else if (toolRef.type === "tool_reference") {
          if (typeof toolRef.name !== "string" || toolRef.name.length === 0) {
            throw badRequest(`${blockParam}.tool.name must be a non-empty string`, `${blockParam}.tool.name`);
          }
          state.removedTools.delete(toolRef.name);
        } else {
          throw badRequest(`${blockParam}.tool.type '${String(toolRef.type ?? "")}' is not supported`, `${blockParam}.tool.type`);
        }
        break;
      }
      case "tool_removal": {
        const toolRef = asRecord(block.tool);
        if (!toolRef) throw badRequest(`${blockParam}.tool must be an object`, `${blockParam}.tool`);
        if (toolRef.type === "tool_reference") {
          if (typeof toolRef.name !== "string" || toolRef.name.length === 0) {
            throw badRequest(`${blockParam}.tool.name must be a non-empty string`, `${blockParam}.tool.name`);
          }
          state.removedTools.add(toolRef.name);
        } else {
          throw badRequest(`${blockParam}.tool.type '${String(toolRef.type ?? "")}' is not supported`, `${blockParam}.tool.type`);
        }
        break;
      }
      default:
        throw badRequest(
          `${blockParam}.type '${String(block.type ?? "")}' is not valid in a system message`,
          `${blockParam}.type`,
        );
    }
  }
  if (!cleared && sysTexts.length > 0) {
    state.pushSystem(sysTexts.join("\n\n"));
  }
}

function leadingSystemText(system: string | null, messages: ChatMessage[]): string {
  const parts: string[] = [];
  if (system) parts.push(system);
  for (const m of messages) {
    if (m.role !== "system") break;
    if (typeof m.content === "string" && m.content) parts.push(m.content);
  }
  return parts.join("\n\n");
}

function convertMessages(rawMessages: unknown): ConvertedMessagesResult {
  if (!Array.isArray(rawMessages)) throw badRequest("messages must be an array", "messages");
  const out: ChatMessage[] = [];
  const pendingSystem: ChatMessage[] = [];
  const state: SystemParseState = {
    addedTools: new Map<string, ChatTool>(),
    removedTools: new Set<string>(),
    effortOverride: null,
    pushSystem: (content: string) => {
      if (!content) return;
      const msg: ChatMessage = { role: "system", content };
      const last = out.at(-1);
      // Defer mid-conversation system messages that sit between assistant(tool_calls)
      // (or partial tool_result turns) and following tool_result turns so Chat
      // Completions assistant(tool_calls) -> tool* adjacency stays valid.
      if (last && (last.role === "tool" || (last.role === "assistant" && (last.tool_calls?.length ?? 0) > 0))) {
        pendingSystem.push(msg);
      } else {
        out.push(msg);
      }
    },
  };

  const flushPendingSystem = () => {
    if (pendingSystem.length > 0) out.push(...pendingSystem.splice(0));
  };

  for (let i = 0; i < rawMessages.length; i++) {
    const raw = rawMessages[i];
    const msg = asRecord(raw);
    if (!msg) throw badRequest(`messages[${i}] must be an object`, `messages[${i}]`);
    const role = String(msg.role ?? "");
    if (role !== "user" && role !== "assistant" && role !== "system") {
      throw badRequest(
        `messages[${i}].role must be 'user', 'assistant', or 'system' (got '${role}')`,
        `messages[${i}].role`,
      );
    }

    if (role === "system") {
      parseSystemMessage(msg, i, rawMessages, state);
      continue;
    }

    if (msg.clear_at !== undefined && msg.clear_at !== null) {
      throw badRequest(`messages[${i}].clear_at is only permitted on role 'system' messages`, `messages[${i}].clear_at`);
    }
    if (msg.output_config !== undefined && msg.output_config !== null) {
      throw badRequest(
        `messages[${i}].output_config is only permitted on role 'system' messages`,
        `messages[${i}].output_config`,
      );
    }

    if (role === "assistant") {
      // BetaSystemMessageParam.output_config applies per-turn; clear any
      // earlier turn's override once an assistant turn completes.
      state.effortOverride = null;
    }

    if (typeof msg.content === "string") {
      flushPendingSystem();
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
        case "search_result": {
          const sr = searchResultText(block);
          if (sr) {
            if (role === "assistant") assistantTexts.push(sr);
            else parts.push({ type: "text", text: sr });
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
        case "tool_search_tool_result":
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

    flushPendingSystem();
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

  flushPendingSystem();
  return {
    messages: out,
    addedTools: state.addedTools,
    removedTools: state.removedTools,
    effortOverride: state.effortOverride,
  };
}

function convertTools(rawTools: unknown): { tools: ChatTool[]; original: unknown[] } {
  const tools: ChatTool[] = [];
  const original: unknown[] = [];
  if (!Array.isArray(rawTools)) return { tools, original };
  for (let i = 0; i < rawTools.length; i++) {
    const t = asRecord(rawTools[i]);
    if (!t) continue;
    original.push(t);
    const converted = convertToolDefinition(t, `tools[${i}]`, false);
    if (converted) tools.push(converted);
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

function thinkingConfig(body: Record<string, any>): {
  effort: string | null;
  want: boolean;
  display: "summarized" | "omitted";
  budget: number | null;
} {
  const t = asRecord(body.thinking);
  if (!t || t.type === "disabled") return { effort: null, want: false, display: "summarized", budget: null };
  if (t.type !== "enabled" && t.type !== "adaptive" && t.type !== "between_tools") {
    return { effort: null, want: false, display: "summarized", budget: null };
  }
  const display = t.display === "omitted" ? "omitted" : "summarized";
  let budget: number | null = null;
  if (t.type === "enabled" && t.budget_tokens !== undefined && t.budget_tokens !== null) {
    const rawBudget = Number(t.budget_tokens);
    if (!Number.isFinite(rawBudget) || !Number.isInteger(rawBudget) || rawBudget <= 0) {
      throw badRequest("thinking.budget_tokens must be a positive integer", "thinking.budget_tokens");
    }
    budget = rawBudget;
  }
  const effort = budget == null ? "medium" : budget <= 2048 ? "low" : budget <= 8192 ? "medium" : "high";
  return { effort, want: true, display, budget };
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

  if (
    typeof body.max_tokens !== "number" ||
    !Number.isFinite(body.max_tokens) ||
    !Number.isInteger(body.max_tokens) ||
    body.max_tokens < 0
  ) {
    throw badRequest("max_tokens is required and must be a non-negative integer", "max_tokens");
  }
  const requestedMaxTokens = body.max_tokens;
  const maxTokens = Math.min(requestedMaxTokens, info.output);

  const system = parseTopLevelSystem(body.system);
  const { messages, addedTools, removedTools, effortOverride } = convertMessages(body.messages);
  if (messages.length === 0) throw badRequest("messages must not be empty", "messages");
  if (!info.vision && hasImageContent(messages)) {
    throw unsupported(`Model '${requestedModel}' does not support image inputs`, "messages");
  }

  const { tools: baseTools, original } = convertTools(body.tools);
  const tools: ChatTool[] = baseTools.filter((t) => !removedTools.has(t.function.name));
  for (const added of addedTools.values()) {
    if (removedTools.has(added.function.name)) continue;
    const idx = tools.findIndex((t) => t.function.name === added.function.name);
    if (idx >= 0) tools[idx] = added;
    else tools.push(added);
  }
  const envMessages: ChatMessage[] = system ? [{ role: "system", content: system }, ...messages] : messages;
  const resolvedEnvHint = resolveEnvHintForMessages(envMessages, opts.cfg, opts.envHint);
  const effective = resolveEffectiveTools(tools, opts.cfg, resolvedEnvHint);
  const injectedTools = effective.injected;
  const toolChoice = convertToolChoice(body.tool_choice);
  const toolAliases = buildToolAliasMap({
    clientTools: tools,
    messages,
    toolChoice,
    cfg: opts.cfg,
  });
  const thinking = thinkingConfig(body);
  const thinkingDisabled = asRecord(body.thinking)?.type === "disabled";
  if (body.output_config !== undefined && body.output_config !== null && !asRecord(body.output_config)) {
    throw badRequest("output_config must be an object", "output_config");
  }
  const topEffort = parseEffort(asRecord(body.output_config)?.effort, "output_config.effort");
  const requestedEffort = thinkingDisabled ? null : (effortOverride ?? topEffort ?? thinking.effort);
  const reasoningEffort = resolveModelReasoningEffort(requestedEffort, info.reasoningEfforts);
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
    systemOrInstructions: leadingSystemText(system, messages) || null,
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
    toolAliases,
    toolChoice,
    parallelToolCalls: !body.tool_choice?.disable_parallel_tool_use,
    maxTokens,
    temperature: temperature != null && Number.isFinite(temperature) ? temperature : null,
    topP: topP != null && Number.isFinite(topP) ? topP : null,
    stopSequences: stopSequences && stopSequences.length > 0 ? stopSequences : null,
    responseFormat,
    reasoningEffort,
    wantThinking: thinking.want,
    thinkingDisplay: thinking.display,
    thinkingBudget,
    stream: body.stream === true,
    sessionKey,
    metadata: body.metadata ?? null,
    raw: body,
    signatureSeed: `sig:${sessionKey}`,
    envHint: resolvedEnvHint,
  };
}
