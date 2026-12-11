import type { AppContext } from "../context.ts";
import { explicitSession, requestId } from "../context.ts";
import { buildUpstreamHeaders } from "../identity.ts";
import { mintProjectId, mintResponseId, mintSessionId } from "../util/ids.ts";
import { GatewayError, badRequest, notFound, toGatewayError, upstreamError } from "../util/errors.ts";
import { estimateChatTokens } from "../translate/common.ts";
import { collectEvents } from "../upstream/stream.ts";
import { buildResponse, createResponseEnvelope, prepareResponses, ResponsesStream } from "../translate/responses.ts";
import type { ResponsesPlan } from "../translate/responses.ts";
import { buildResponsesChat } from "../translate/upstream.ts";
import type { ChatMessage, TokenUsage, UpstreamEvent } from "../upstream/types.ts";
import type { UpstreamMeta } from "../upstream/runner.ts";
import { sseResponse } from "../util/sse.ts";
import type { StoredResponse } from "../store.ts";

function sessionFor(ctx: AppContext, plan: ResponsesPlan) {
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

function assistantContext(result: {
  text: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
}): ChatMessage {
  return {
    role: "assistant",
    content: result.text || null,
    ...(result.toolCalls.length > 0
      ? {
          tool_calls: result.toolCalls.map((c) => ({
            id: c.id,
            type: "function" as const,
            function: { name: c.name, arguments: c.arguments },
          })),
        }
      : {}),
  };
}

function persist(
  ctx: AppContext,
  plan: ResponsesPlan,
  response: Record<string, unknown>,
  result: { text: string; toolCalls: Array<{ id: string; name: string; arguments: string }>; usage: TokenUsage },
  createdAt: number,
  status = String(response.status ?? "completed"),
): void {
  if (!plan.store) return;
  const id = String(response.id);
  // Injected core tools are a wire-fingerprint requirement, not part of the
  // client-visible conversation. Keeping them in the stored context would
  // replay an assistant tool_call with no matching tool result on the next
  // previous_response_id turn.
  const visibleCalls = result.toolCalls.filter((call) => !plan.injectedTools.has(call.name));
  const assistant =
    result.text || visibleCalls.length > 0
      ? assistantContext({ text: result.text, toolCalls: visibleCalls })
      : null;
  const record: StoredResponse = {
    id,
    sessionKey: plan.sessionKey,
    requestedModel: plan.requestedModel,
    upstreamModel: plan.upstreamModel,
    createdAt,
    completedAt: status === "completed" ? Math.floor(Date.now() / 1000) : null,
    status,
    store: true,
    previousResponseId: plan.previousResponseId,
    conversationId: plan.conversationId,
    response,
    context: assistant ? [...plan.messages, assistant] : [...plan.messages],
    inputItems: plan.inputItems,
    outputItems: (response.output as unknown[]) ?? [],
    usage: result.usage,
    expiresAt: Date.now() + ctx.cfg.responseTtlMs,
  };
  ctx.store.putResponse(record);
  if (plan.conversationId) {
    ctx.store.appendConversationItems(plan.conversationId, [...plan.inputItems, ...(record.outputItems as unknown[])]);
  }
}

async function execute(
  ctx: AppContext,
  plan: ResponsesPlan,
  signal?: AbortSignal,
  meta?: UpstreamMeta,
  fixed?: { id: string; createdAt: number; allowQuotaFailover?: boolean },
): Promise<{
  response: Record<string, unknown>;
  result: ReturnType<typeof collectEvents>;
  meta: UpstreamMeta;
  id: string;
  createdAt: number;
}> {
  const session = sessionFor(ctx, plan);
  const id = fixed?.id ?? mintResponseId();
  const createdAt = fixed?.createdAt ?? Math.floor(Date.now() / 1000);
  const m: UpstreamMeta = meta ?? { routeId: null, status: null, attempts: 0, quotaExhausted: false };
  const req = {
    baseUrl: ctx.cfg.upstreamBaseUrl,
    body: buildResponsesChat(plan, ctx.cfg),
    sessionId: session.upstreamSessionId,
    projectId: session.projectId,
    apiKey: ctx.cfg.upstreamApiKey,
    userAgent: ctx.cfg.userAgent,
    headers: buildUpstreamHeaders(ctx.cfg, session.upstreamSessionId, session.projectId),
    headerTimeoutMs: ctx.cfg.headerTimeoutMs,
    chunkTimeoutMs: ctx.cfg.chunkTimeoutMs,
    totalTimeoutMs: ctx.cfg.totalTimeoutMs,
  };
  const allowQuotaFailover =
    fixed?.allowQuotaFailover ??
    (ctx.cfg.quotaFailover &&
      !plan.previousResponseId &&
      ctx.store.countResponsesForSession(plan.sessionKey) === 0);
  const events: UpstreamEvent[] = [];
  for await (const ev of ctx.runner.stream(req, {
    sessionKey: plan.sessionKey,
    model: plan.requestedModel,
    signal,
    meta: m,
    allowQuotaFailover,
    country: session.country,
  })) {
    events.push(ev);
  }
  const result = collectEvents(events);
  if (result.error) throw upstreamError(result.error);
  const response = buildResponse({
    plan,
    id,
    createdAt,
    text: result.text,
    reasoning: result.reasoning,
    toolCalls: result.toolCalls,
    finishReason: result.finishReason,
    usage: result.usage,
  });
  persist(ctx, plan, response, result, createdAt, String(response.status));
  return { response, result, meta: m, id, createdAt };
}

function responseHeaders(ctx: AppContext, meta: UpstreamMeta, requestIdValue: string): Headers {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "x-request-id": requestIdValue,
  });
  if (meta.routeId) {
    headers.set("x-egress-route", meta.routeId);
    const route = ctx.pool.list().find((r) => r.id === meta.routeId);
    if (route?.egressIp) headers.set("x-egress-ip", route.egressIp);
  }
  if (meta.attempts) headers.set("x-gateway-attempts", String(meta.attempts));
  return headers;
}

export async function handleResponses(req: Request, ctx: AppContext, body: Record<string, any>): Promise<Response> {
  const rid = requestId();
  const started = Date.now();
  const apiKey =
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
    req.headers.get("x-api-key") ??
    "anonymous";
  let plan: ResponsesPlan;
  try {
    plan = prepareResponses(body, {
      cfg: ctx.cfg,
      registry: ctx.registry,
      store: ctx.store,
      apiKey,
      explicitSession: explicitSession(req),
    });
  } catch (err) {
    const e = toGatewayError(err);
    ctx.store.logRequest({ endpoint: "responses", status: e.status, error: e.message });
    throw e;
  }

  if (plan.background && !plan.store) {
    throw badRequest("background responses require store=true", "store");
  }

  if (plan.background) {
    const session = sessionFor(ctx, plan);
    const id = mintResponseId();
    const createdAt = Math.floor(Date.now() / 1000);
    const envelope = createResponseEnvelope(plan, id, "queued", createdAt);
    ctx.store.putResponse({
      id,
      sessionKey: plan.sessionKey,
      requestedModel: plan.requestedModel,
      upstreamModel: plan.upstreamModel,
      createdAt,
      completedAt: null,
      status: "queued",
      store: true,
      previousResponseId: plan.previousResponseId,
      conversationId: plan.conversationId,
      response: envelope,
      context: plan.messages,
      inputItems: plan.inputItems,
      outputItems: [],
      usage: null,
      expiresAt: Date.now() + ctx.cfg.responseTtlMs,
    });
    const ctrl = new AbortController();
    ctx.background.set(id, ctrl);
    void (async () => {
      const meta: UpstreamMeta = { routeId: null, status: null, attempts: 0, quotaExhausted: false };
      let logError: string | undefined;
      try {
        ctx.store.patchResponse(id, { status: "in_progress", response: { ...envelope, status: "in_progress" } });
        const result = await execute(ctx, plan, ctrl.signal, meta, { id, createdAt, allowQuotaFailover: true });
        ctx.store.patchResponse(id, {
          status: "completed",
          completedAt: Math.floor(Date.now() / 1000),
          response: result.response,
          outputItems: (result.response.output as unknown[]) ?? [],
          usage: result.result.usage,
        });
      } catch (err) {
        const e = toGatewayError(err);
        logError = e.message;
        const current = ctx.store.getResponse(id);
        const failed = {
          ...(current?.response ?? envelope),
          status: ctrl.signal.aborted ? "cancelled" : "failed",
          error: ctrl.signal.aborted ? null : { code: e.code ?? "internal_error", message: e.message },
        };
        ctx.store.patchResponse(id, {
          status: String(failed.status),
          response: failed,
          completedAt: Math.floor(Date.now() / 1000),
        });
        ctx.log.warn("background response failed", { id, error: e.message });
      } finally {
        ctx.background.delete(id);
        ctx.store.logRequest({
          endpoint: "responses.background",
          model: plan.requestedModel,
          routeId: meta.routeId ?? undefined,
          status: meta.status ?? 500,
          latencyMs: Date.now() - started,
          tokensIn: 0,
          tokensOut: 0,
          error: ctrl.signal.aborted ? "cancelled" : logError,
        });
      }
    })();
    return new Response(JSON.stringify(envelope), { status: 200, headers: responseHeaders(ctx, { routeId: null, status: 200, attempts: 0, quotaExhausted: false }, rid) });
  }

  if (plan.stream) {
    const session = sessionFor(ctx, plan);
    const id = mintResponseId();
    const createdAt = Math.floor(Date.now() / 1000);
    const meta: UpstreamMeta = { routeId: null, status: null, attempts: 0, quotaExhausted: false };
    const abort = new AbortController();
    const onReqAbort = () => abort.abort();
    req.signal.addEventListener("abort", onReqAbort, { once: true });

    const upstreamReq = {
      baseUrl: ctx.cfg.upstreamBaseUrl,
      body: buildResponsesChat(plan, ctx.cfg),
      sessionId: session.upstreamSessionId,
      projectId: session.projectId,
      apiKey: ctx.cfg.upstreamApiKey,
      userAgent: ctx.cfg.userAgent,
      headers: buildUpstreamHeaders(ctx.cfg, session.upstreamSessionId, session.projectId),
      headerTimeoutMs: ctx.cfg.headerTimeoutMs,
      chunkTimeoutMs: ctx.cfg.chunkTimeoutMs,
      totalTimeoutMs: ctx.cfg.totalTimeoutMs,
    };
    const allowQuotaFailover =
      ctx.cfg.quotaFailover &&
      !plan.previousResponseId &&
      ctx.store.countResponsesForSession(plan.sessionKey) === 0;
    const gen = ctx.runner.stream(upstreamReq, {
      sessionKey: plan.sessionKey,
      model: plan.requestedModel,
      signal: abort.signal,
      meta,
      allowQuotaFailover,
      country: session.country,
    });

    // Pull the first event before committing SSE headers so pre-stream
    // failures (quota, auth, transport) still produce a real HTTP error.
    let first: IteratorResult<UpstreamEvent>;
    try {
      first = await gen.next();
    } catch (err) {
      req.signal.removeEventListener("abort", onReqAbort);
      const e = toGatewayError(err);
      ctx.store.logRequest({
        endpoint: "responses.stream",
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
        const adapter = new ResponsesStream(plan, id, writer);
        let streamError: string | null = null;
        adapter.start();
        try {
          if (!first.done) adapter.onEvent(first.value);
          for await (const ev of gen) adapter.onEvent(ev);
          const response = adapter.finish();
          const result = adapter.getResult();
          persist(ctx, plan, response, {
            text: result.text,
            toolCalls: result.toolCalls,
            usage: result.usage,
          }, createdAt, String(response.status));
        } catch (err) {
          streamError = err instanceof Error ? err.message : String(err);
          if (!abort.signal.aborted) adapter.fail(streamError);
        } finally {
          ctx.store.logRequest({
            endpoint: "responses.stream",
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
    headers.set("x-request-id", rid);
    headers.set("x-upstream-model", plan.upstreamModel);
    if (meta.routeId) {
      headers.set("x-egress-route", meta.routeId);
      const route = ctx.pool.list().find((r) => r.id === meta.routeId);
      if (route?.egressIp) headers.set("x-egress-ip", route.egressIp);
    }
    return new Response(base.body, { status: base.status, headers });
  }

  const meta: UpstreamMeta = { routeId: null, status: null, attempts: 0, quotaExhausted: false };
  try {
    const { response, result } = await execute(ctx, plan, req.signal, meta);
    ctx.store.logRequest({
      endpoint: "responses",
      model: plan.requestedModel,
      routeId: meta.routeId ?? undefined,
      status: meta.status ?? 200,
      latencyMs: Date.now() - started,
      tokensIn: result.usage.inputTokens,
      tokensOut: result.usage.outputTokens,
    });
    const headers = responseHeaders(ctx, meta, rid);
    headers.set("x-upstream-model", plan.upstreamModel);
    return new Response(JSON.stringify(response), { status: 200, headers });
  } catch (err) {
    const e = toGatewayError(err);
    ctx.store.logRequest({
      endpoint: "responses",
      model: plan.requestedModel,
      routeId: meta.routeId ?? undefined,
      status: e.status,
      latencyMs: Date.now() - started,
      error: e.message,
    });
    throw e;
  }
}

export async function handleGetResponse(id: string, ctx: AppContext): Promise<Response> {
  const stored = ctx.store.getResponse(id);
  if (!stored || !stored.response) throw notFound(`Response '${id}' not found`);
  return new Response(JSON.stringify(stored.response), {
    headers: { "content-type": "application/json; charset=utf-8", "x-request-id": requestId() },
  });
}

export async function handleDeleteResponse(id: string, ctx: AppContext): Promise<Response> {
  const stored = ctx.store.getResponse(id);
  if (!stored) throw notFound(`Response '${id}' not found`);
  ctx.background.get(id)?.abort();
  ctx.store.deleteResponse(id);
  return Response.json({ id, object: "response.deleted", deleted: true });
}

export async function handleCancelResponse(id: string, ctx: AppContext): Promise<Response> {
  const stored = ctx.store.getResponse(id);
  if (!stored || !stored.response) throw notFound(`Response '${id}' not found`);
  ctx.background.get(id)?.abort();
  const response = { ...stored.response, status: "cancelled" };
  ctx.store.patchResponse(id, { status: "cancelled", response, completedAt: Math.floor(Date.now() / 1000) });
  return new Response(JSON.stringify(response), {
    headers: { "content-type": "application/json; charset=utf-8", "x-request-id": requestId() },
  });
}

export async function handleInputItems(id: string, ctx: AppContext): Promise<Response> {
  const stored = ctx.store.getResponse(id);
  if (!stored) throw notFound(`Response '${id}' not found`);
  const data = stored.inputItems;
  return Response.json({
    object: "list",
    data,
    first_id: (data[0] as any)?.id ?? null,
    last_id: (data.at(-1) as any)?.id ?? null,
    has_more: false,
  });
}

export async function handleInputTokens(req: Request, ctx: AppContext, body: Record<string, any>): Promise<Response> {
  const apiKey =
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
    req.headers.get("x-api-key") ??
    "anonymous";
  const plan = prepareResponses({ ...body, stream: false, background: false, store: false }, {
    cfg: ctx.cfg,
    registry: ctx.registry,
    store: ctx.store,
    apiKey,
    explicitSession: explicitSession(req),
  });
  const inputTokens = estimateChatTokens(plan.messages) + 2;
  return Response.json({ object: "response.input_tokens", input_tokens: inputTokens });
}
