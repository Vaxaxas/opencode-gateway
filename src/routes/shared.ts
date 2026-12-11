import type { AppContext } from "../context.ts";
import { buildUpstreamHeaders } from "../identity.ts";
import type { SessionRecord } from "../store.ts";
import type { UpstreamMeta } from "../upstream/runner.ts";
import type { UpstreamRequest } from "../upstream/types.ts";
import { mintProjectId, mintSessionId } from "../util/ids.ts";

export function extractApiKey(req: Request, preferXApiKey = false): string {
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
  const xApiKey = req.headers.get("x-api-key")?.trim() ?? "";
  return preferXApiKey ? (xApiKey || bearer) : (bearer || xApiKey);
}

export function getOrCreateSession(
  ctx: AppContext,
  sessionKey: string,
  requestedModel: string,
): SessionRecord {
  let session = ctx.store.getSession(sessionKey);
  if (!session) {
    const createdAt = Date.now();
    session = {
      key: sessionKey,
      upstreamSessionId: mintSessionId(sessionKey, createdAt),
      projectId: mintProjectId(ctx.cfg.opencodeWorkdir),
      createdAt,
      lastUsedAt: createdAt,
      requestedModel,
      country: null,
      routeId: null,
    };
    ctx.store.upsertSession(session);
  } else {
    ctx.store.touchSession(sessionKey, requestedModel);
    session.lastUsedAt = Date.now();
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
