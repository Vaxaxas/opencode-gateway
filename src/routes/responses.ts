import type { AppContext } from "../context.ts";
import { explicitSession, requestId, trackInflight } from "../context.ts";
import { mintResponseId } from "../util/ids.ts";
import { badRequest, notFound, toGatewayError } from "../util/errors.ts";
import { compactHistoryImages, estimateChatTokens, filterAndRemapToolCalls } from "../translate/common.ts";
import { buildResponse, createResponseEnvelope, prepareResponses, ResponsesStream } from "../translate/responses.ts";
import type { ResponsesPlan } from "../translate/responses.ts";
import { buildResponsesChat } from "../translate/upstream.ts";
import { extractRequestEnvHint } from "../identity.ts";
import type { ChatMessage, CollectedCompletion, TokenUsage } from "../upstream/types.ts";
import type { UpstreamMeta } from "../upstream/runner.ts";
import type { StoredResponse } from "../store.ts";
import {
  applyGatewayHeaders,
  collectUpstream,
  extractApiKey,
  getOrCreateSession,
  streamUpstreamToSse,
} from "./shared.ts";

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
  const { accepted: visibleCalls } = filterAndRemapToolCalls(
    result.toolCalls,
    plan.clientTools,
    plan.injectedTools,
  );
  const assistant =
    result.text || visibleCalls.length > 0
      ? assistantContext({ text: result.text, toolCalls: visibleCalls })
      : null;
  const rawContext = assistant ? [...plan.messages, assistant] : [...plan.messages];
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
    context: compactHistoryImages(rawContext, 2),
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
  result: CollectedCompletion;
  meta: UpstreamMeta;
  id: string;
  createdAt: number;
}> {
  const id = fixed?.id ?? mintResponseId();
  const createdAt = fixed?.createdAt ?? Math.floor(Date.now() / 1000);
  const { result, meta: resolvedMeta } = await collectUpstream(ctx, {
    sessionKey: plan.sessionKey,
    requestedModel: plan.requestedModel,
    projectWorkdir: plan.envHint?.workdir,
    body: buildResponsesChat(plan, ctx.cfg),
    signal,
    meta,
    allowQuotaFailover: fixed?.allowQuotaFailover ?? ctx.cfg.quotaFailover,
  });
  const { accepted, remapped, dropped } = filterAndRemapToolCalls(
    result.toolCalls,
    plan.clientTools,
    plan.injectedTools,
  );
  if (dropped.length > 0) {
    ctx.log.warn("dropped injected core tool call(s)", {
      endpoint: "responses",
      session: plan.sessionKey,
      route: resolvedMeta.routeId,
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
      endpoint: "responses",
      session: plan.sessionKey,
      route: resolvedMeta.routeId,
      remapped,
      emittedToolCalls: accepted.length,
    });
  } else if (result.finishReason === "tool_calls" && accepted.length === 0) {
    ctx.log.warn("upstream finished with tool_calls but 0 client tool calls emitted", {
      endpoint: "responses",
      session: plan.sessionKey,
      route: resolvedMeta.routeId,
      textLen: result.text.length,
      tokensOut: result.usage.outputTokens,
    });
  }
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
  return { response, result, meta: resolvedMeta, id, createdAt };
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
      envHint: extractRequestEnvHint(req.headers, ctx.cfg),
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
    getOrCreateSession(ctx, plan.sessionKey, plan.requestedModel, plan.envHint?.workdir);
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
      context: compactHistoryImages(plan.messages, 2),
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
    const id = mintResponseId();
    const createdAt = Math.floor(Date.now() / 1000);
    return streamUpstreamToSse(ctx, {
      endpoint: "responses.stream",
      requestId: rid,
      started,
      sessionKey: plan.sessionKey,
      requestedModel: plan.requestedModel,
      projectWorkdir: plan.envHint?.workdir,
      upstreamModel: plan.upstreamModel,
      body: buildResponsesChat(plan, ctx.cfg),
      reqSignal: req.signal,
      createAdapter: (writer) => new ResponsesStream(plan, id, writer, createdAt),
      onComplete: (adapter, meta) => {
        const response = adapter.finish();
        const result = adapter.getResult();
        const respUsage = response.usage as Record<string, number> | undefined;
        const tokensIn = result.usage.inputTokens || Number(respUsage?.input_tokens ?? 0);
        const tokensOut = result.usage.outputTokens || Number(respUsage?.output_tokens ?? 0);
        if (result.droppedInjectedTools.length > 0) {
          ctx.log.warn("dropped injected core tool call(s)", {
            endpoint: "responses.stream",
            session: plan.sessionKey,
            route: meta.routeId,
            dropped: result.droppedInjectedTools,
            remapped: result.remappedInjectedTools,
            emittedToolCalls: result.toolCalls.length,
            textLen: result.text.length,
            finishReason: result.finishReason,
            tokensIn,
            tokensOut,
          });
        } else if (result.remappedInjectedTools.length > 0) {
          ctx.log.info("remapped injected core tool call(s) to client tool", {
            endpoint: "responses.stream",
            session: plan.sessionKey,
            route: meta.routeId,
            remapped: result.remappedInjectedTools,
            emittedToolCalls: result.toolCalls.length,
          });
        } else if (result.finishReason === "tool_calls" && result.toolCalls.length === 0) {
          ctx.log.warn("upstream finished with tool_calls but 0 client tool calls emitted", {
            endpoint: "responses.stream",
            session: plan.sessionKey,
            route: meta.routeId,
            textLen: result.text.length,
            tokensOut,
          });
        }
        persist(
          ctx,
          plan,
          response,
          { text: result.text, toolCalls: result.toolCalls, usage: result.usage },
          createdAt,
          String(response.status),
        );
        return { tokensIn, tokensOut };
      },
    });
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
    envHint: extractRequestEnvHint(req.headers, ctx.cfg),
  });
  const inputTokens = estimateChatTokens(plan.messages) + 2;
  return Response.json({ object: "response.input_tokens", input_tokens: inputTokens });
}
