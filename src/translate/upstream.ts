import type { Config } from "../config.ts";
import type { ResponsesPlan } from "./responses.ts";
import type { AnthropicPlan } from "./anthropic.ts";
import type { ChatMessage, ChatTool } from "../upstream/types.ts";
import { ensureEnvBlock, mergeCoreTools } from "../identity.ts";
import { applyTruncation } from "./responses.ts";
import { estimateChatTokens, trimMessages } from "./common.ts";
import { estimateJsonTokens } from "../util/text.ts";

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
  };
  messages: ChatMessage[];
  cfg: Config;
  user?: string | null;
  promptCacheKey?: string | null;
}

function finalize(opts: FinalizeOptions): Record<string, unknown> {
  const { cfg, plan } = opts;
  const messages = ensureEnvBlock(opts.messages, cfg);
  const merged = mergeCoreTools(plan.clientTools, cfg);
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
  const messages = applyTruncation(plan);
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
  const mergedTools = mergeCoreTools(plan.clientTools, cfg).tools;
  const toolTokens = mergedTools.length > 0 ? estimateJsonTokens(mergedTools) + 8 : 0;
  // Anthropic clients usually send a context-sized history; trim only when it
  // clearly exceeds the upstream window.
  if (estimateChatTokens(messages, mergedTools) > plan.modelInfo.context - maxTokens) {
    messages = trimMessages(messages, Math.max(1024, plan.modelInfo.context - maxTokens - toolTokens));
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
    },
    messages,
    cfg,
    user: plan.metadata?.user_id ? String(plan.metadata.user_id) : null,
    promptCacheKey: null,
  });
}
