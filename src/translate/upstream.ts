import type { Config } from "../config.ts";
import type { ResponsesPlan } from "./responses-input.ts";
import type { AnthropicPlan } from "./anthropic-input.ts";
import type { ChatMessage, ChatTool } from "../upstream/types.ts";
import {
  ensureEnvBlock,
  resolveEffectiveTools,
  resolveEnvHintForMessages,
  type RequestEnvHint,
} from "../identity.ts";
import { estimateChatTokens, trimToBudget } from "./common.ts";

interface FinalizeOptions {
  plan: {
    upstreamModel: string;
    modelInfo: { output: number };
    maxTokens: number;
    temperature: number | null;
    topP: number | null;
    stop: string[] | null;
    responseFormat: Record<string, unknown> | null;
    reasoningEffort: string | null;
    toolChoice: unknown;
    parallelToolCalls: boolean;
    clientTools: ChatTool[];
    envHint?: RequestEnvHint;
  };
  messages: ChatMessage[];
  cfg: Config;
  user?: string | null;
  promptCacheKey?: string | null;
}

function finalize(opts: FinalizeOptions): Record<string, unknown> {
  const { cfg, plan } = opts;
  const effectiveHint = resolveEnvHintForMessages(opts.messages, cfg, plan.envHint);
  const messages = ensureEnvBlock(opts.messages, cfg, effectiveHint);
  const merged = resolveEffectiveTools(plan.clientTools, cfg, effectiveHint);
  const tools = merged.tools;
  const toolChoice = merged.defaultNothing
    ? "none"
    : (plan.toolChoice ?? (tools.length > 0 ? "auto" : undefined));

  let maxTokens = Math.max(1, Math.min(plan.maxTokens, plan.modelInfo.output));
  if (plan.reasoningEffort && maxTokens < 2048) maxTokens = Math.min(plan.modelInfo.output, 2048);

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
  if (plan.reasoningEffort) body.reasoning_effort = plan.reasoningEffort;
  if (opts.user) body.user = opts.user;
  if (opts.promptCacheKey) body.prompt_cache_key = opts.promptCacheKey;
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
      envHint: plan.envHint,
    },
    messages,
    cfg,
    user: plan.raw.user ?? plan.raw.safety_identifier ?? null,
    promptCacheKey: plan.raw.prompt_cache_key ?? null,
  });
}

export function buildAnthropicChat(plan: AnthropicPlan, cfg: Config): Record<string, unknown> {
  let messages = plan.messages;
  if (plan.system) {
    messages = [{ role: "system", content: plan.system }, ...messages];
  }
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
      envHint: plan.envHint,
    },
    messages,
    cfg,
    user: plan.metadata?.user_id ? String(plan.metadata.user_id) : null,
    promptCacheKey: null,
  });
}
