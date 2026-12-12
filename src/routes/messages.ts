import type { AppContext } from "../context.ts";
import { explicitSession, requestId } from "../context.ts";
import { toGatewayError } from "../util/errors.ts";
import { mintAnthropicMessageId } from "../util/ids.ts";
import { estimateChatTokens, filterAndRemapToolCalls } from "../translate/common.ts";
import { AnthropicStream, buildAnthropicMessage, prepareMessages } from "../translate/anthropic.ts";
import type { AnthropicPlan } from "../translate/anthropic.ts";
import { buildAnthropicChat } from "../translate/upstream.ts";
import { extractRequestEnvHint } from "../identity.ts";
import type { UpstreamMeta } from "../upstream/runner.ts";
import {
  applyGatewayHeaders,
  collectUpstream,
  extractApiKey,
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
        if (diag.droppedInjectedTools.length > 0) {
          ctx.log.warn("dropped injected core tool call(s)", {
            endpoint: "messages.stream",
            session: plan.sessionKey,
            route: meta.routeId,
            dropped: diag.droppedInjectedTools,
            remapped: diag.remappedInjectedTools,
            emittedToolCalls: diag.emittedToolCalls,
            textLen: diag.textLen,
            finishReason: diag.finishReason,
            tokensIn: usage.inputTokens,
            tokensOut: usage.outputTokens,
          });
        } else if (diag.remappedInjectedTools.length > 0) {
          ctx.log.info("remapped injected core tool call(s) to client tool", {
            endpoint: "messages.stream",
            session: plan.sessionKey,
            route: meta.routeId,
            remapped: diag.remappedInjectedTools,
            emittedToolCalls: diag.emittedToolCalls,
          });
        } else if (diag.finishReason === "tool_calls" && diag.emittedToolCalls === 0) {
          ctx.log.warn("upstream finished with tool_calls but 0 client tool calls emitted", {
            endpoint: "messages.stream",
            session: plan.sessionKey,
            route: meta.routeId,
            textLen: diag.textLen,
            tokensOut: usage.outputTokens,
          });
        }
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
    if (dropped.length > 0) {
      ctx.log.warn("dropped injected core tool call(s)", {
        endpoint: "messages",
        session: plan.sessionKey,
        route: meta.routeId,
        dropped,
        remapped,
        emittedToolCalls: accepted.length,
        textLen: result.text.length,
        finishReason: result.finishReason,
        tokensIn: result.usage.inputTokens,
        tokensOut: result.usage.outputTokens,
      });
    } else if (remapped.length > 0) {
      ctx.log.info("remapped injected core tool call(s) to client tool", {
        endpoint: "messages",
        session: plan.sessionKey,
        route: meta.routeId,
        remapped,
        emittedToolCalls: accepted.length,
      });
    } else if (result.finishReason === "tool_calls" && accepted.length === 0) {
      ctx.log.warn("upstream finished with tool_calls but 0 client tool calls emitted", {
        endpoint: "messages",
        session: plan.sessionKey,
        route: meta.routeId,
        textLen: result.text.length,
        tokensOut: result.usage.outputTokens,
      });
    }
    const message = buildAnthropicMessage({
      plan,
      text: result.text,
      reasoning: result.reasoning,
      toolCalls: result.toolCalls,
      finishReason: result.finishReason,
      usage: result.usage,
      id: mintAnthropicMessageId(),
    });
    ctx.store.logRequest({
      endpoint: "messages",
      model: plan.requestedModel,
      routeId: meta.routeId ?? undefined,
      status: meta.status ?? 200,
      latencyMs: Date.now() - started,
      tokensIn: result.usage.inputTokens,
      tokensOut: result.usage.outputTokens,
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
    estimateChatTokens(plan.messages) +
    (plan.system ? Math.ceil(plan.system.length / 4) : 0) +
    (plan.clientTools.length > 0 ? Math.ceil(JSON.stringify(plan.clientTools).length / 4) : 0);
  return Response.json({ input_tokens: tokens });
}
