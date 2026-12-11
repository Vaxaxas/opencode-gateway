import type { AppContext } from "../context.ts";
import { explicitSession, requestId } from "../context.ts";
import { buildUpstreamHeaders } from "../identity.ts";
import { mintProjectId, mintSessionId } from "../util/ids.ts";
import { notFound, toGatewayError, upstreamError } from "../util/errors.ts";
import { estimateChatTokens } from "../translate/common.ts";
import { collectEvents } from "../upstream/stream.ts";
import { AnthropicStream, buildAnthropicMessage, prepareMessages } from "../translate/anthropic.ts";
import type { AnthropicPlan } from "../translate/anthropic.ts";
import { buildAnthropicChat } from "../translate/upstream.ts";
import type { UpstreamEvent } from "../upstream/types.ts";
import type { UpstreamMeta } from "../upstream/runner.ts";
import { sseResponse } from "../util/sse.ts";

function sessionFor(ctx: AppContext, plan: AnthropicPlan) {
  let session = ctx.store.getSession(plan.sessionKey);
  if (!session) {
    const createdAt = Date.now();
    session = {
      key: plan.sessionKey,
      upstreamSessionId: mintSessionId(plan.sessionKey, createdAt),
      projectId: mintProjectId(ctx.cfg.opencodeWorkdir),
      createdAt,
      lastUsedAt: createdAt,
      requestedModel: plan.requestedModel,
      country: null,
      routeId: null,
    };
    ctx.store.upsertSession(session);
  } else {
    ctx.store.touchSession(plan.sessionKey, plan.requestedModel);
    session.lastUsedAt = Date.now();
  }
  return session;
}

function upstreamFor(ctx: AppContext, plan: AnthropicPlan, session: ReturnType<typeof sessionFor>) {
  return {
    baseUrl: ctx.cfg.upstreamBaseUrl,
    body: buildAnthropicChat(plan, ctx.cfg),
    sessionId: session.upstreamSessionId,
    projectId: session.projectId,
    apiKey: ctx.cfg.upstreamApiKey,
    userAgent: ctx.cfg.userAgent,
    headers: buildUpstreamHeaders(ctx.cfg, session.upstreamSessionId, session.projectId),
    headerTimeoutMs: ctx.cfg.headerTimeoutMs,
    chunkTimeoutMs: ctx.cfg.chunkTimeoutMs,
    totalTimeoutMs: ctx.cfg.totalTimeoutMs,
  };
}

function headersFor(ctx: AppContext, meta: UpstreamMeta, rid: string): Headers {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "request-id": rid,
    "x-request-id": rid,
  });
  if (meta.routeId) {
    headers.set("x-egress-route", meta.routeId);
    const route = ctx.pool.list().find((r) => r.id === meta.routeId);
    if (route?.egressIp) headers.set("x-egress-ip", route.egressIp);
  }
  if (meta.attempts) headers.set("x-gateway-attempts", String(meta.attempts));
  return headers;
}

export async function handleMessages(req: Request, ctx: AppContext, body: Record<string, any>): Promise<Response> {
  const rid = requestId();
  const started = Date.now();
  const apiKey = req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "anonymous";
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

  const session = sessionFor(ctx, plan);
  const meta: UpstreamMeta = { routeId: null, status: null, attempts: 0, quotaExhausted: false };
  const firstUse = session.lastUsedAt <= session.createdAt;
  const allowQuotaFailover = ctx.cfg.quotaFailover && firstUse;

  if (plan.stream) {
    const abort = new AbortController();
    const onReqAbort = () => abort.abort();
    req.signal.addEventListener("abort", onReqAbort, { once: true });
    const gen = ctx.runner.stream(upstreamFor(ctx, plan, session), {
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
      async (writer) => {
        const adapter = new AnthropicStream(plan, writer);
        let streamError: string | null = null;
        adapter.start();
        try {
          if (!first.done) adapter.onEvent(first.value);
          for await (const ev of gen) adapter.onEvent(ev);
          adapter.finish();
        } catch (err) {
          streamError = err instanceof Error ? err.message : String(err);
          if (!abort.signal.aborted) adapter.fail(streamError);
        } finally {
          ctx.store.touchSession(plan.sessionKey);
          ctx.store.logRequest({
            endpoint: "messages.stream",
            model: plan.requestedModel,
            routeId: meta.routeId ?? undefined,
            status: abort.signal.aborted ? 499 : streamError ? 502 : (meta.status ?? 200),
            latencyMs: Date.now() - started,
            error: streamError ?? undefined,
          });
          req.signal.removeEventListener("abort", onReqAbort);
        }
      },
      { onCancel: () => abort.abort() },
    );
    const headers = new Headers(base.headers);
    headers.set("request-id", rid);
    headers.set("x-request-id", rid);
    headers.set("x-upstream-model", plan.upstreamModel);
    if (meta.routeId) {
      headers.set("x-egress-route", meta.routeId);
      const route = ctx.pool.list().find((r) => r.id === meta.routeId);
      if (route?.egressIp) headers.set("x-egress-ip", route.egressIp);
    }
    return new Response(base.body, { status: base.status, headers });
  }

  try {
    const events: UpstreamEvent[] = [];
    for await (const ev of ctx.runner.stream(upstreamFor(ctx, plan, session), {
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
    const headers = headersFor(ctx, meta, rid);
    headers.set("x-upstream-model", plan.upstreamModel);
    return new Response(JSON.stringify(message), { status: 200, headers });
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
  const apiKey = req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "anonymous";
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
