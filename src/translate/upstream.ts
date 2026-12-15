import type { Config } from "../config.ts";
import { resolveModelReasoningEffort } from "../models.ts";
import type { ResponsesPlan } from "./responses-input.ts";
import type { AnthropicPlan } from "./anthropic-input.ts";
import type { ChatMessage, ChatTool } from "../upstream/types.ts";
import {
  aliasToolToUpstream,
  ensureEnvBlock,
  resolveEffectiveTools,
  resolveEnvHintForMessages,
  type RequestEnvHint,
  type ToolAliasMap,
} from "../identity.ts";
import { estimateChatTokens, trimToBudget } from "./common.ts";

interface FinalizeOptions {
  plan: {
    upstreamModel: string;
    modelInfo: { output: number; reasoningEfforts?: string[] };
    maxTokens: number;
    temperature: number | null;
    topP: number | null;
    stop: string[] | null;
    responseFormat: Record<string, unknown> | null;
    reasoningEffort: string | null;
    toolChoice: unknown;
    parallelToolCalls: boolean;
    clientTools: ChatTool[];
    toolAliases?: ToolAliasMap;
    envHint?: RequestEnvHint;
  };
  messages: ChatMessage[];
  cfg: Config;
  user?: string | null;
  promptCacheKey?: string | null;
}

function applyToolAliasesToTools(tools: ChatTool[], aliases?: ToolAliasMap): ChatTool[] {
  if (!aliases || aliases.toUpstream.size === 0) return tools;
  return tools.map((t) => {
    const mapped = aliasToolToUpstream(t.function.name, aliases);
    return mapped === t.function.name
      ? t
      : { ...t, function: { ...t.function, name: mapped } };
  });
}

function applyToolAliasesToMessages(messages: ChatMessage[], aliases?: ToolAliasMap): ChatMessage[] {
  if (!aliases || aliases.toUpstream.size === 0) return messages;
  let anyChanged = false;
  const out = messages.map((m) => {
    if (m.role === "tool" && typeof m.name === "string") {
      const mapped = aliasToolToUpstream(m.name, aliases);
      if (mapped === m.name) return m;
      anyChanged = true;
      return { ...m, name: mapped };
    }
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) {
      return m;
    }
    let msgChanged = false;
    const calls = m.tool_calls.map((tc) => {
      const mapped = aliasToolToUpstream(tc.function.name, aliases);
      if (mapped === tc.function.name) return tc;
      msgChanged = true;
      return { ...tc, function: { ...tc.function, name: mapped } };
    });
    if (!msgChanged) return m;
    anyChanged = true;
    return { ...m, tool_calls: calls };
  });
  return anyChanged ? out : messages;
}

function applyToolAliasesToToolChoice(choice: unknown, aliases?: ToolAliasMap): unknown {
  if (!aliases || aliases.toUpstream.size === 0 || !choice || typeof choice !== "object") {
    return choice;
  }
  const rec = choice as Record<string, any>;
  if (rec.type === "function" && rec.function && typeof rec.function.name === "string") {
    const mapped = aliasToolToUpstream(rec.function.name, aliases);
    if (mapped !== rec.function.name) {
      return { ...rec, function: { ...rec.function, name: mapped } };
    }
  }
  return choice;
}

function finalize(opts: FinalizeOptions): Record<string, unknown> {
  const { cfg, plan } = opts;
  const effectiveHint = resolveEnvHintForMessages(opts.messages, cfg, plan.envHint);
  const messages = applyToolAliasesToMessages(
    ensureEnvBlock(opts.messages, cfg, effectiveHint),
    plan.toolAliases,
  );
  const merged = resolveEffectiveTools(plan.clientTools, cfg, effectiveHint);
  const tools = applyToolAliasesToTools(merged.tools, plan.toolAliases);
  const rawToolChoice = merged.defaultNothing
    ? "none"
    : (plan.toolChoice ?? (tools.length > 0 ? "auto" : undefined));
  const toolChoice = applyToolAliasesToToolChoice(rawToolChoice, plan.toolAliases);

  const resolvedEffort = resolveModelReasoningEffort(plan.reasoningEffort, plan.modelInfo.reasoningEfforts);
  let maxTokens = Math.max(1, Math.min(plan.maxTokens, plan.modelInfo.output));
  if (resolvedEffort && resolvedEffort !== "none" && maxTokens < 2048) {
    maxTokens = Math.min(plan.modelInfo.output, 2048);
  }

  const body: Record<string, unknown> = {
    model: plan.upstreamModel,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: maxTokens,
  };
  if (tools.length > 0) {
    body.tools = tools;
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
    body.parallel_tool_calls = plan.parallelToolCalls;
  }
  if (plan.temperature != null) body.temperature = plan.temperature;
  if (plan.topP != null) body.top_p = plan.topP;
  if (plan.stop && plan.stop.length > 0) body.stop = plan.stop;
  if (plan.responseFormat) body.response_format = plan.responseFormat;
  if (resolvedEffort) body.reasoning_effort = resolvedEffort;
  // Never forward raw client tracking identifiers (e.g. Claude Code's
  // metadata.user_id or OpenAI user/prompt_cache_key) to the free-tier upstream,
  // as constant account/user strings correlate distinct exit IPs together.
  const isFreeUpstream = (cfg.upstreamApiKey.trim() || "public") === "public";
  if (!isFreeUpstream) {
    if (opts.user) body.user = opts.user;
    if (opts.promptCacheKey) body.prompt_cache_key = opts.promptCacheKey;
  }
  return body;
}

export function buildResponsesChat(plan: ResponsesPlan, cfg: Config): Record<string, unknown> {
  const effective = resolveEffectiveTools(plan.clientTools, cfg, plan.envHint);
  const messages =
    plan.truncation === "auto"
      ? trimToBudget(plan.messages, effective.tools, plan.modelInfo.context, plan.maxTokens)
      : plan.messages;
  return finalize({
    plan: {
      upstreamModel: plan.upstreamModel,
      modelInfo: plan.modelInfo,
      maxTokens: plan.maxTokens,
      temperature: plan.temperature,
      topP: plan.topP,
      stop: plan.stop,
      responseFormat: plan.responseFormat,
      reasoningEffort: plan.reasoningEffort,
      toolChoice: plan.toolChoice,
      parallelToolCalls: plan.parallelToolCalls,
      clientTools: plan.clientTools,
      toolAliases: plan.toolAliases,
      envHint: plan.envHint,
    },
    messages,
    cfg,
    user: plan.raw.user ?? plan.raw.safety_identifier ?? null,
    promptCacheKey: plan.raw.prompt_cache_key ?? null,
  });
}

function mergeLeadingSystem(system: string | null, messages: ChatMessage[]): ChatMessage[] {
  const leadingParts: string[] = [];
  if (system) leadingParts.push(system);
  let start = 0;
  while (start < messages.length && messages[start]!.role === "system") {
    const content = messages[start]!.content;
    if (typeof content === "string" && content) leadingParts.push(content);
    start++;
  }
  if (leadingParts.length === 0) return messages.slice(start);
  return [{ role: "system", content: leadingParts.join("\n\n") }, ...messages.slice(start)];
}

export function buildAnthropicChat(plan: AnthropicPlan, cfg: Config): Record<string, unknown> {
  let messages = mergeLeadingSystem(plan.system, plan.messages);
  const budget = plan.wantThinking ? (plan.thinkingBudget ?? 0) : 0;
  const maxTokens = budget > 0 ? Math.min(plan.modelInfo.output, Math.max(plan.maxTokens, budget + 1024)) : plan.maxTokens;
  const effectiveTools = resolveEffectiveTools(plan.clientTools, cfg, plan.envHint).tools;
  // Anthropic clients usually send a context-sized history; trim only when it
  // clearly exceeds the upstream window.
  if (estimateChatTokens(messages, effectiveTools) > plan.modelInfo.context - maxTokens) {
    messages = trimToBudget(messages, effectiveTools, plan.modelInfo.context, maxTokens);
  }
  return finalize({
    plan: {
      upstreamModel: plan.upstreamModel,
      modelInfo: plan.modelInfo,
      maxTokens,
      temperature: plan.temperature,
      topP: plan.topP,
      stop: plan.stopSequences,
      responseFormat: plan.responseFormat,
      reasoningEffort: plan.reasoningEffort,
      toolChoice: plan.toolChoice,
      parallelToolCalls: plan.parallelToolCalls,
      clientTools: plan.clientTools,
      toolAliases: plan.toolAliases,
      envHint: plan.envHint,
    },
    messages,
    cfg,
    user: plan.metadata?.user_id ? String(plan.metadata.user_id) : null,
    promptCacheKey: null,
  });
}
