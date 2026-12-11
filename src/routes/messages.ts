import type { AppContext } from "../context.ts";
import { explicitSession, requestId, trackInflight } from "../context.ts";
import { toGatewayError, upstreamError } from "../util/errors.ts";
import { estimateChatTokens } from "../translate/common.ts";
import { collectEvents } from "../upstream/stream.ts";
import { AnthropicStream, buildAnthropicMessage, prepareMessages } from "../translate/anthropic.ts";
import type { AnthropicPlan } from "../translate/anthropic.ts";
import { buildAnthropicChat } from "../translate/upstream.ts";
import type { TokenUsage, UpstreamEvent } from "../upstream/types.ts";
import type { UpstreamMeta } from "../upstream/runner.ts";
import { sseResponse } from "../util/sse.ts";
import { applyGatewayHeaders, buildUpstreamRequest, extractApiKey, getOrCreateSession } from "./shared.ts";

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
    });
  } catch (err) {
    const e = toGatewayError(err);
    ctx.store.logRequest({ endpoint: "messages", status: e.status, error: e.message });
    throw e;
  }

  const session = getOrCreateSession(ctx, plan.sessionKey, plan.requestedModel);
  const meta: UpstreamMeta = { routeId: null, status: null, attempts: 0, quotaExhausted: false };
  const allowQuotaFailover = ctx.cfg.quotaFailover;
  const upstreamReq = buildUpstreamRequest(ctx, session, buildAnthropicChat(plan, ctx.cfg));

  if (plan.stream) {
    const abort = new AbortController();
    const onReqAbort = () => abort.abort();
    req.signal.addEventListener("abort", onReqAbort, { once: true });
    if (req.signal.aborted) abort.abort();
    const gen = ctx.runner.stream(upstreamReq, {
      sessionKey: plan.sessionKey,
      model: plan.requestedModel,
      signal: abort.signal,
      meta,
      allowQuotaFailover,
      country: session.country,
    });

    let first: IteratorResult<UpstreamEvent>;
    try {
      first = await gen.next();
    } catch (err) {
      req.signal.removeEventListener("abort", onReqAbort);
      const e = toGatewayError(err);
      ctx.store.logRequest({
        endpoint: "messages.stream",
        model: plan.requestedModel,
        routeId: meta.routeId ?? undefined,
        status: e.status,
        latencyMs: Date.now() - started,
        error: e.message,
      });
      throw e;
    }

    const base = sseResponse(
      (writer) =>
        trackInflight(
          ctx,
          (async () => {
            const adapter = new AnthropicStream(plan, writer);
            let streamError: string | null = null;
            let streamStatus: number | null = null;
            let streamUsage: TokenUsage | null = null;
            try {
              adapter.start();
              const handleEvent = (ev: UpstreamEvent): boolean => {
                adapter.onEvent(ev);
                if (ev.type === "error") {
                  streamError = ev.message;
                  streamStatus = 502;
                  return false;
                }
                return true;
              };
              const ok = first.done ? true : handleEvent(first.value);
              if (ok) {
                for await (const ev of gen) {
                  if (!handleEvent(ev)) break;
                }
              }
              adapter.finish();
              if (!streamError) streamUsage = adapter.getUsage();
            } catch (err) {
              const e = toGatewayError(err);
              streamError = e.message;
              streamStatus = e.status;
              if (!abort.signal.aborted) {
                adapter.fail(e.expose ? e.message : "Internal server error");
              }
            } finally {
              await gen.return?.(undefined).catch(() => {});
              ctx.store.touchSession(plan.sessionKey);
              ctx.store.logRequest({
                endpoint: "messages.stream",
                model: plan.requestedModel,
                routeId: meta.routeId ?? undefined,
                status: abort.signal.aborted
                  ? 499
                  : streamError
                    ? streamStatus && streamStatus >= 400
                      ? streamStatus
                      : 502
                    : (meta.status ?? 200),
                latencyMs: Date.now() - started,
                tokensIn: streamUsage?.inputTokens,
                tokensOut: streamUsage?.outputTokens,
                error: streamError ?? undefined,
              });
              req.signal.removeEventListener("abort", onReqAbort);
            }
          })(),
        ),
      { onCancel: () => abort.abort() },
    );
    const headers = applyGatewayHeaders(new Headers(base.headers), ctx, meta, {
      requestId: rid,
      upstreamModel: plan.upstreamModel,
      includeAnthropicRequestId: true,
    });
    return new Response(base.body, { status: base.status, headers });
  }

  try {
    const events: UpstreamEvent[] = [];
    for await (const ev of ctx.runner.stream(upstreamReq, {
      sessionKey: plan.sessionKey,
      model: plan.requestedModel,
      signal: req.signal,
      meta,
      allowQuotaFailover,
      country: session.country,
    })) {
      events.push(ev);
    }
    const result = collectEvents(events);
    if (result.error) throw upstreamError(result.error);
    ctx.store.touchSession(plan.sessionKey);
    const message = buildAnthropicMessage({
      plan,
      text: result.text,
      reasoning: result.reasoning,
      toolCalls: result.toolCalls,
      finishReason: result.finishReason,
      usage: result.usage,
      id: `msg_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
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
    { cfg: ctx.cfg, registry: ctx.registry, apiKey, explicitSession: explicitSession(req) },
  );
  const tokens =
    estimateChatTokens(plan.messages) +
    (plan.system ? Math.ceil(plan.system.length / 4) : 0) +
    (plan.clientTools.length > 0 ? Math.ceil(JSON.stringify(plan.clientTools).length / 4) : 0);
  return Response.json({ input_tokens: tokens });
}
