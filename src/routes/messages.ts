import type { AppContext } from "../context.ts";
import { explicitSession, requestId } from "../context.ts";
import { toGatewayError } from "../util/errors.ts";
import { mintAnthropicMessageId } from "../util/ids.ts";
import { estimateChatTokens, estimateTokens, filterAndRemapToolCalls } from "../translate/common.ts";
import { AnthropicStream, buildAnthropicMessage, prepareMessages } from "../translate/anthropic.ts";
import type { AnthropicPlan } from "../translate/anthropic.ts";
import { buildAnthropicChat } from "../translate/upstream.ts";
import { extractRequestEnvHint } from "../identity.ts";
import type { UpstreamMeta } from "../upstream/runner.ts";
import {
  applyGatewayHeaders,
  collectUpstream,
  extractApiKey,
  logToolCallDiagnostics,
  streamUpstreamToSse,
} from "./shared.ts";

function headersFor(
  ctx: AppContext,
  meta: UpstreamMeta,
  rid: string,
  upstreamModel?: string,
): Headers {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
  });
  return applyGatewayHeaders(headers, ctx, meta, {
    requestId: rid,
    upstreamModel,
    includeAnthropicRequestId: true,
  });
}

export async function handleMessages(req: Request, ctx: AppContext, body: Record<string, any>): Promise<Response> {
  const rid = requestId();
  const started = Date.now();
  const apiKey = extractApiKey(req, true) || "anonymous";
  let plan: AnthropicPlan;
  try {
    plan = prepareMessages(body, {
      cfg: ctx.cfg,
      registry: ctx.registry,
      apiKey,
      explicitSession: explicitSession(req),
      envHint: extractRequestEnvHint(req.headers, ctx.cfg),
    });
  } catch (err) {
    const e = toGatewayError(err);
    ctx.store.logRequest({ endpoint: "messages", status: e.status, error: e.message });
    throw e;
  }

  const upstreamBody = buildAnthropicChat(plan, ctx.cfg);

  if (plan.stream) {
    return streamUpstreamToSse(ctx, {
      endpoint: "messages.stream",
      requestId: rid,
      started,
      sessionKey: plan.sessionKey,
      requestedModel: plan.requestedModel,
      projectWorkdir: plan.envHint?.workdir,
      upstreamModel: plan.upstreamModel,
      includeAnthropicRequestId: true,
      body: upstreamBody,
      reqSignal: req.signal,
      createAdapter: (writer) => new AnthropicStream(plan, writer),
      onComplete: (adapter, meta) => {
        adapter.finish();
        const usage = adapter.getUsage();
        const diag = adapter.getDiagnostics();
        logToolCallDiagnostics(ctx, {
          endpoint: "messages.stream",
          sessionKey: plan.sessionKey,
          routeId: meta.routeId,
          dropped: diag.droppedInjectedTools,
          remapped: diag.remappedInjectedTools,
          emittedToolCalls: diag.emittedToolCalls,
          textLen: diag.textLen,
          finishReason: diag.finishReason,
          tokensIn: usage.inputTokens,
          tokensOut: usage.outputTokens,
        });
        return { tokensIn: usage.inputTokens, tokensOut: usage.outputTokens };
      },
    });
  }

  const meta: UpstreamMeta = { routeId: null, status: null, attempts: 0, quotaExhausted: false };
  try {
    const { result } = await collectUpstream(ctx, {
      sessionKey: plan.sessionKey,
      requestedModel: plan.requestedModel,
      projectWorkdir: plan.envHint?.workdir,
      body: upstreamBody,
      signal: req.signal,
      meta,
    });
    ctx.store.touchSession(plan.sessionKey);
    const { accepted, remapped, dropped } = filterAndRemapToolCalls(
      result.toolCalls,
      plan.clientTools,
      plan.injectedTools,
    );
    const message = buildAnthropicMessage({
      plan,
      text: result.text,
      reasoning: result.reasoning,
      toolCalls: result.toolCalls,
      finishReason: result.finishReason,
      usage: result.usage,
      id: mintAnthropicMessageId(),
    });
    const msgUsage = message.usage as Record<string, number> | undefined;
    const tokensIn = result.usage.inputTokens || Number(msgUsage?.input_tokens ?? 0);
    const tokensOut = result.usage.outputTokens || Number(msgUsage?.output_tokens ?? 0);
    logToolCallDiagnostics(ctx, {
      endpoint: "messages",
      sessionKey: plan.sessionKey,
      routeId: meta.routeId,
      dropped,
      remapped,
      emittedToolCalls: accepted.length,
      textLen: result.text.length,
      finishReason: result.finishReason,
      tokensIn,
      tokensOut,
    });
    ctx.store.logRequest({
      endpoint: "messages",
      model: plan.requestedModel,
      routeId: meta.routeId ?? undefined,
      status: meta.status ?? 200,
      latencyMs: Date.now() - started,
      tokensIn,
      tokensOut,
    });
    return new Response(JSON.stringify(message), {
      status: 200,
      headers: headersFor(ctx, meta, rid, plan.upstreamModel),
    });
  } catch (err) {
    const e = toGatewayError(err);
    ctx.store.logRequest({
      endpoint: "messages",
      model: plan.requestedModel,
      routeId: meta.routeId ?? undefined,
      status: e.status,
      latencyMs: Date.now() - started,
      error: e.message,
    });
    throw e;
  }
}

export async function handleCountTokens(req: Request, ctx: AppContext, body: Record<string, any>): Promise<Response> {
  const apiKey = extractApiKey(req, true) || "anonymous";
  const budget = Number(body.thinking?.budget_tokens ?? 0) || 0;
  const maxTokens = Math.max(1, Number(body.max_tokens ?? 0) || 1, budget + 1);
  const plan = prepareMessages(
    { ...body, max_tokens: maxTokens, stream: false },
    {
      cfg: ctx.cfg,
      registry: ctx.registry,
      apiKey,
      explicitSession: explicitSession(req),
      envHint: extractRequestEnvHint(req.headers, ctx.cfg),
    },
  );
  const tokens =
    estimateChatTokens(plan.messages, plan.clientTools) + estimateTokens(plan.system ?? "");
  return Response.json({ input_tokens: tokens });
}
