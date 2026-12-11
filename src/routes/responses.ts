import type { AppContext } from "../context.ts";
import { explicitSession, requestId, trackInflight } from "../context.ts";
import { mintResponseId } from "../util/ids.ts";
import { badRequest, notFound, toGatewayError, upstreamError } from "../util/errors.ts";
import { estimateChatTokens } from "../translate/common.ts";
import { collectEvents } from "../upstream/stream.ts";
import { buildResponse, createResponseEnvelope, prepareResponses, ResponsesStream } from "../translate/responses.ts";
import type { ResponsesPlan } from "../translate/responses.ts";
import { buildResponsesChat } from "../translate/upstream.ts";
import type { ChatMessage, TokenUsage, UpstreamEvent } from "../upstream/types.ts";
import type { UpstreamMeta } from "../upstream/runner.ts";
import { sseResponse } from "../util/sse.ts";
import type { StoredResponse } from "../store.ts";
import { applyGatewayHeaders, buildUpstreamRequest, extractApiKey, getOrCreateSession } from "./shared.ts";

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
  fixed?: { id: string; createdAt: number; allowQuotaFailover?: boolean; skipPersist?: boolean },
): Promise<{
  response: Record<string, unknown>;
  result: ReturnType<typeof collectEvents>;
  meta: UpstreamMeta;
  id: string;
  createdAt: number;
}> {
  const session = getOrCreateSession(ctx, plan.sessionKey, plan.requestedModel);
  const id = fixed?.id ?? mintResponseId();
  const createdAt = fixed?.createdAt ?? Math.floor(Date.now() / 1000);
  const m: UpstreamMeta = meta ?? { routeId: null, status: null, attempts: 0, quotaExhausted: false };
  const req = buildUpstreamRequest(ctx, session, buildResponsesChat(plan, ctx.cfg));
  const allowQuotaFailover = fixed?.allowQuotaFailover ?? ctx.cfg.quotaFailover;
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
  if (!fixed?.skipPersist) {
    persist(ctx, plan, response, result, createdAt, String(response.status));
  }
  return { response, result, meta: m, id, createdAt };
}

function responseHeaders(
  ctx: AppContext,
  meta: UpstreamMeta,
  requestIdValue: string,
  upstreamModel?: string,
): Headers {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
  });
  return applyGatewayHeaders(headers, ctx, meta, { requestId: requestIdValue, upstreamModel });
}

export async function handleResponses(req: Request, ctx: AppContext, body: Record<string, any>): Promise<Response> {
  const rid = requestId();
  const started = Date.now();
  const apiKey = extractApiKey(req, true) || "anonymous";
  let plan: ResponsesPlan;
  try {
    plan = prepareResponses(body, {
      cfg: ctx.cfg,
      registry: ctx.registry,
      store: ctx.store,
      apiKey,
      explicitSession: explicitSession(req),
    });
    if (plan.background && !plan.store) {
      throw badRequest("background responses require store=true", "store");
    }
  } catch (err) {
    const e = toGatewayError(err);
    ctx.store.logRequest({ endpoint: "responses", status: e.status, error: e.message });
    throw e;
  }

  if (plan.background) {
    getOrCreateSession(ctx, plan.sessionKey, plan.requestedModel);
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
    void trackInflight(
      ctx,
      (async () => {
        const meta: UpstreamMeta = { routeId: null, status: null, attempts: 0, quotaExhausted: false };
        let logError: string | undefined;
        let logStatus: number | null = null;
        let bgUsage: TokenUsage | null = null;
        try {
          ctx.store.patchResponse(id, { status: "in_progress", response: { ...envelope, status: "in_progress" } });
          const result = await execute(ctx, plan, ctrl.signal, meta, {
            id,
            createdAt,
            allowQuotaFailover: ctx.cfg.quotaFailover,
            skipPersist: true,
          });
          const current = ctx.store.getResponse(id);
          if (!ctrl.signal.aborted && current?.status !== "cancelled") {
            bgUsage = result.result.usage;
            persist(ctx, plan, result.response, result.result, createdAt, String(result.response.status));
          }
        } catch (err) {
          const e = toGatewayError(err);
          logError = e.message;
          logStatus = e.status;
          const current = ctx.store.getResponse(id);
          if (!ctrl.signal.aborted && current?.status !== "cancelled") {
            const failed = {
              ...(current?.response ?? envelope),
              status: "failed",
              error: { code: e.code ?? "internal_error", message: e.message },
            };
            ctx.store.patchResponse(id, {
              status: "failed",
              response: failed,
              completedAt: Math.floor(Date.now() / 1000),
            });
            ctx.log.warn("background response failed", { id, error: e.message });
          }
        } finally {
          ctx.background.delete(id);
          ctx.store.logRequest({
            endpoint: "responses.background",
            model: plan.requestedModel,
            routeId: meta.routeId ?? undefined,
            status: ctrl.signal.aborted ? 499 : logStatus ?? (meta.status ?? 200),
            latencyMs: Date.now() - started,
            tokensIn: bgUsage?.inputTokens ?? 0,
            tokensOut: bgUsage?.outputTokens ?? 0,
            error: ctrl.signal.aborted ? "cancelled" : logError,
          });
        }
      })(),
    );
    return new Response(JSON.stringify(envelope), {
      status: 200,
      headers: responseHeaders(ctx, { routeId: null, status: 200, attempts: 0, quotaExhausted: false }, rid),
    });
  }

  if (plan.stream) {
    const session = getOrCreateSession(ctx, plan.sessionKey, plan.requestedModel);
    const id = mintResponseId();
    const createdAt = Math.floor(Date.now() / 1000);
    const meta: UpstreamMeta = { routeId: null, status: null, attempts: 0, quotaExhausted: false };
    const abort = new AbortController();
    const onReqAbort = () => abort.abort();
    req.signal.addEventListener("abort", onReqAbort, { once: true });
    if (req.signal.aborted) abort.abort();

    const upstreamReq = buildUpstreamRequest(ctx, session, buildResponsesChat(plan, ctx.cfg));
    const gen = ctx.runner.stream(upstreamReq, {
      sessionKey: plan.sessionKey,
      model: plan.requestedModel,
      signal: abort.signal,
      meta,
      allowQuotaFailover: ctx.cfg.quotaFailover,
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
      (writer) =>
        trackInflight(
          ctx,
          (async () => {
            const adapter = new ResponsesStream(plan, id, writer);
            let streamError: string | null = null;
            let streamStatus: number | null = null;
            let streamUsage: { inputTokens: number; outputTokens: number } | null = null;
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
              const response = adapter.finish();
              const result = adapter.getResult();
              const respUsage = response.usage as Record<string, number> | undefined;
              streamUsage = {
                inputTokens: result.usage.inputTokens || Number(respUsage?.input_tokens ?? 0),
                outputTokens: result.usage.outputTokens || Number(respUsage?.output_tokens ?? 0),
              };
              persist(ctx, plan, response, {
                text: result.text,
                toolCalls: result.toolCalls,
                usage: result.usage,
              }, createdAt, String(response.status));
            } catch (err) {
              const e = toGatewayError(err);
              streamError = e.message;
              streamStatus = e.status;
              if (!abort.signal.aborted) {
                adapter.fail(e.expose ? e.message : "Internal server error");
              }
            } finally {
              await gen.return?.(undefined).catch(() => {});
              ctx.store.logRequest({
                endpoint: "responses.stream",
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
    });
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
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: responseHeaders(ctx, meta, rid, plan.upstreamModel),
    });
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
  if (stored.status === "cancelled") {
    return new Response(JSON.stringify(stored.response), {
      headers: { "content-type": "application/json; charset=utf-8", "x-request-id": requestId() },
    });
  }
  if (stored.status !== "queued" && stored.status !== "in_progress") {
    throw badRequest(`Cannot cancel response with status '${stored.status}'`);
  }
  const response = { ...stored.response, status: "cancelled" };
  ctx.store.patchResponse(id, { status: "cancelled", response, completedAt: Math.floor(Date.now() / 1000) });
  ctx.background.get(id)?.abort();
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
  const apiKey = extractApiKey(req, true) || "anonymous";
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
