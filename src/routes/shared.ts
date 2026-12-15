import type { AppContext } from "../context.ts";
import { linkAbortSignal, trackInflight } from "../context.ts";
import { buildUpstreamBaseHeaders } from "../identity.ts";
import type { SessionRecord } from "../store.ts";
import type { UpstreamMeta } from "../upstream/runner.ts";
import { collectEvents } from "../upstream/stream.ts";
import type { CollectedCompletion, FinishReason, UpstreamEvent, UpstreamRequest } from "../upstream/types.ts";
import { rateLimited, toGatewayError, upstreamError } from "../util/errors.ts";
import { mintProjectId, mintSessionId } from "../util/ids.ts";
import { sseResponse, type SseWriter } from "../util/sse.ts";
import {
  tenantIdForApiKey,
  type DroppedToolRecord,
  type RemappedToolRecord,
} from "../translate/common.ts";

export function extractApiKey(req: Request, preferXApiKey = false): string {
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
  const xApiKey = req.headers.get("x-api-key")?.trim() ?? "";
  return preferXApiKey ? (xApiKey || bearer) : (bearer || xApiKey);
}

export function requestTenantId(req: Request, cfg: AppContext["cfg"]): string | null {
  if (cfg.apiKeys.length <= 1) return null;
  return tenantIdForApiKey(extractApiKey(req, true) || "anonymous");
}

export function logToolCallDiagnostics(
  ctx: AppContext,
  opts: {
    endpoint: string;
    sessionKey: string;
    routeId: string | null;
    dropped: DroppedToolRecord[];
    remapped: RemappedToolRecord[];
    emittedToolCalls: number;
    textLen: number;
    finishReason: FinishReason;
    tokensIn: number;
    tokensOut: number;
  },
): void {
  if (opts.dropped.length > 0) {
    ctx.log.warn("dropped injected core tool call(s)", {
      endpoint: opts.endpoint,
      session: opts.sessionKey,
      route: opts.routeId,
      dropped: opts.dropped,
      remapped: opts.remapped,
      emittedToolCalls: opts.emittedToolCalls,
      textLen: opts.textLen,
      finishReason: opts.finishReason,
      tokensIn: opts.tokensIn,
      tokensOut: opts.tokensOut,
    });
  } else if (opts.remapped.length > 0) {
    ctx.log.info("remapped injected core tool call(s) to client tool", {
      endpoint: opts.endpoint,
      session: opts.sessionKey,
      route: opts.routeId,
      remapped: opts.remapped,
      emittedToolCalls: opts.emittedToolCalls,
    });
  } else if (opts.finishReason === "tool_calls" && opts.emittedToolCalls === 0) {
    ctx.log.warn("upstream finished with tool_calls but 0 client tool calls emitted", {
      endpoint: opts.endpoint,
      session: opts.sessionKey,
      route: opts.routeId,
      textLen: opts.textLen,
      tokensOut: opts.tokensOut,
    });
  }
}

const SHARED_DOT_PROJECT_ID = mintProjectId(".");

function legacySharedProjectId(
  projectWorkdir: string | null | undefined,
  defaultWorkdir: string,
): string {
  const explicit = projectWorkdir?.trim();
  if (explicit && explicit !== ".") return mintProjectId(explicit);
  const configured = defaultWorkdir.trim();
  if (configured && configured !== ".") return mintProjectId(configured);
  return SHARED_DOT_PROJECT_ID;
}

function resolveProjectId(
  sessionKey: string,
  projectWorkdir: string | null | undefined,
  defaultWorkdir: string,
): string {
  const explicit = projectWorkdir?.trim();
  if (explicit && explicit !== ".") return mintProjectId(`session:${sessionKey}:${explicit}`);
  const configured = defaultWorkdir.trim();
  if (configured && configured !== ".") return mintProjectId(`session:${sessionKey}:${configured}`);
  // Isolate every session onto an independent 40-hex project ID so distinct
  // sessions, tenants, and exit IPs never collide on a shared upstream project bucket.
  return mintProjectId(`session:${sessionKey}`);
}

export function getOrCreateSession(
  ctx: AppContext,
  sessionKey: string,
  requestedModel: string,
  projectWorkdir?: string | null,
): SessionRecord {
  let session = ctx.store.getSession(sessionKey);
  if (!session) {
    const createdAt = Date.now();
    session = {
      key: sessionKey,
      // Local/legacy column only; actual wire session IDs are minted per egress in UpstreamRunner.
      upstreamSessionId: mintSessionId(sessionKey, createdAt),
      projectId: resolveProjectId(sessionKey, projectWorkdir, ctx.cfg.opencodeWorkdir),
      createdAt,
      lastUsedAt: createdAt,
      requestedModel,
      country: null,
      routeId: null,
    };
    ctx.store.upsertSession(session);
  } else {
    const now = Date.now();
    const legacyShared = legacySharedProjectId(projectWorkdir, ctx.cfg.opencodeWorkdir);
    if (session.projectId === SHARED_DOT_PROJECT_ID || session.projectId === legacyShared) {
      const migrated = resolveProjectId(sessionKey, projectWorkdir, ctx.cfg.opencodeWorkdir);
      if (migrated !== session.projectId) {
        session.projectId = migrated;
        session.lastUsedAt = now;
        session.requestedModel = requestedModel;
        ctx.store.upsertSession(session);
        return session;
      }
    }
    ctx.store.touchSession(sessionKey, requestedModel);
    session.lastUsedAt = now;
  }
  return session;
}

export function buildUpstreamRequest(
  ctx: AppContext,
  session: SessionRecord,
  body: Record<string, unknown>,
): UpstreamRequest & { headers: Record<string, string> } {
  return {
    baseUrl: ctx.cfg.upstreamBaseUrl,
    body,
    sessionCreatedAt: session.createdAt,
    projectId: session.projectId,
    apiKey: ctx.cfg.upstreamApiKey,
    userAgent: ctx.cfg.userAgent,
    headers: buildUpstreamBaseHeaders(ctx.cfg),
    headerTimeoutMs: ctx.cfg.headerTimeoutMs,
    chunkTimeoutMs: ctx.cfg.chunkTimeoutMs,
    totalTimeoutMs: ctx.cfg.totalTimeoutMs,
  };
}

export function applyGatewayHeaders(
  headers: Headers,
  ctx: AppContext,
  meta: UpstreamMeta,
  opts: { requestId: string; upstreamModel?: string; includeAnthropicRequestId?: boolean },
): Headers {
  headers.set("x-request-id", opts.requestId);
  if (opts.includeAnthropicRequestId) headers.set("request-id", opts.requestId);
  if (opts.upstreamModel) headers.set("x-upstream-model", opts.upstreamModel);
  if (meta.routeId) {
    headers.set("x-egress-route", meta.routeId);
    const route = ctx.pool.list().find((r) => r.id === meta.routeId);
    if (route?.egressIp) headers.set("x-egress-ip", route.egressIp);
  }
  if (meta.attempts > 0) headers.set("x-gateway-attempts", String(meta.attempts));
  return headers;
}

export interface SseStreamAdapter {
  start(): void;
  onEvent(ev: UpstreamEvent): void;
  fail(message: string): void;
}

export async function collectUpstream(
  ctx: AppContext,
  opts: {
    sessionKey: string;
    requestedModel: string;
    projectWorkdir?: string | null;
    body: Record<string, unknown>;
    signal?: AbortSignal;
    meta?: UpstreamMeta;
    allowQuotaFailover?: boolean;
  },
): Promise<{ result: CollectedCompletion; meta: UpstreamMeta; session: SessionRecord }> {
  const session = getOrCreateSession(ctx, opts.sessionKey, opts.requestedModel, opts.projectWorkdir);
  const meta: UpstreamMeta = opts.meta ?? { routeId: null, status: null, attempts: 0, quotaExhausted: false };
  const upstreamReq = buildUpstreamRequest(ctx, session, opts.body);
  const { controller, cleanup } = linkAbortSignal(ctx, opts.signal);
  try {
    const events: UpstreamEvent[] = [];
    for await (const ev of ctx.runner.stream(upstreamReq, {
      sessionKey: opts.sessionKey,
      model: opts.requestedModel,
      signal: controller.signal,
      meta,
      allowQuotaFailover: opts.allowQuotaFailover ?? ctx.cfg.quotaFailover,
      country: session.country,
    })) {
      events.push(ev);
    }
    const result = collectEvents(events);
    if (result.error) {
      if (result.errorStatus === 429) throw rateLimited(result.error, 15_000);
      throw upstreamError(result.error, result.errorStatus ?? 502);
    }
    return { result, meta, session };
  } finally {
    cleanup();
  }
}

export interface StreamToSseOptions<TAdapter extends SseStreamAdapter> {
  endpoint: string;
  requestId: string;
  started: number;
  sessionKey: string;
  requestedModel: string;
  projectWorkdir?: string | null;
  upstreamModel?: string;
  includeAnthropicRequestId?: boolean;
  body: Record<string, unknown>;
  reqSignal?: AbortSignal;
  createAdapter: (writer: SseWriter) => TAdapter;
  onComplete: (adapter: TAdapter, meta: UpstreamMeta) => { tokensIn?: number; tokensOut?: number } | void;
}

export async function streamUpstreamToSse<TAdapter extends SseStreamAdapter>(
  ctx: AppContext,
  opts: StreamToSseOptions<TAdapter>,
): Promise<Response> {
  const session = getOrCreateSession(ctx, opts.sessionKey, opts.requestedModel, opts.projectWorkdir);
  const meta: UpstreamMeta = { routeId: null, status: null, attempts: 0, quotaExhausted: false };
  const { controller: abort, cleanup: cleanupAbort } = linkAbortSignal(ctx, opts.reqSignal);
  const upstreamReq = buildUpstreamRequest(ctx, session, opts.body);
  const gen = ctx.runner.stream(upstreamReq, {
    sessionKey: opts.sessionKey,
    model: opts.requestedModel,
    signal: abort.signal,
    meta,
    allowQuotaFailover: ctx.cfg.quotaFailover,
    country: session.country,
  });

  // Pull the first event before committing SSE headers so pre-stream failures
  // (transport, quota, or in-band first-frame errors) still produce a real HTTP error.
  let first: IteratorResult<UpstreamEvent>;
  try {
    first = await gen.next();
    if (!first.done && first.value.type === "error") {
      await gen.return?.(undefined).catch(() => {});
      if (first.value.status === 429) throw rateLimited(first.value.message, 15_000);
      throw upstreamError(first.value.message, first.value.status ?? 502);
    }
  } catch (err) {
    cleanupAbort();
    await gen.return?.(undefined).catch(() => {});
    const e = toGatewayError(err);
    ctx.store.logRequest({
      endpoint: opts.endpoint,
      model: opts.requestedModel,
      routeId: meta.routeId ?? undefined,
      status: e.status,
      latencyMs: Date.now() - opts.started,
      error: e.message,
    });
    throw e;
  }

  const base = sseResponse(
    (writer) =>
      trackInflight(
        ctx,
        (async () => {
          const adapter = opts.createAdapter(writer);
          let streamError: string | null = null;
          let streamStatus: number | null = null;
          let streamUsage: { tokensIn?: number; tokensOut?: number } | null = null;
          try {
            adapter.start();
            const handleEvent = (ev: UpstreamEvent): boolean => {
              adapter.onEvent(ev);
              if (ev.type === "error") {
                streamError = ev.message;
                streamStatus = ev.status ?? 502;
                return false;
              }
              return true;
            };
            const ok = first.done ? true : handleEvent(first.value);
            if (ok && !abort.signal.aborted) {
              for await (const ev of gen) {
                if (!handleEvent(ev)) break;
              }
            }
            if (!streamError && !abort.signal.aborted) {
              const usage = opts.onComplete(adapter, meta);
              if (usage) streamUsage = usage;
            }
          } catch (err) {
            const e = toGatewayError(err);
            streamError = e.message;
            streamStatus = e.status;
            if (!abort.signal.aborted) {
              adapter.fail(e.expose ? e.message : "Internal server error");
            }
          } finally {
            await gen.return?.(undefined).catch(() => {});
            ctx.store.touchSession(opts.sessionKey);
            ctx.store.logRequest({
              endpoint: opts.endpoint,
              model: opts.requestedModel,
              routeId: meta.routeId ?? undefined,
              status: abort.signal.aborted
                ? 499
                : streamError
                  ? streamStatus && streamStatus >= 400
                    ? streamStatus
                    : 502
                  : (meta.status ?? 200),
              latencyMs: Date.now() - opts.started,
              tokensIn: streamUsage?.tokensIn,
              tokensOut: streamUsage?.tokensOut,
              error: streamError ?? undefined,
            });
            cleanupAbort();
          }
        })(),
      ),
    { onCancel: () => abort.abort() },
  );
  const headers = applyGatewayHeaders(new Headers(base.headers), ctx, meta, {
    requestId: opts.requestId,
    upstreamModel: opts.upstreamModel,
    includeAnthropicRequestId: opts.includeAnthropicRequestId,
  });
  return new Response(base.body, { status: base.status, headers });
}
