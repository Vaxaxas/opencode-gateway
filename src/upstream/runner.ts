import type { Config } from "../config.ts";
import { buildUpstreamIdentityHeaders, CORE_TOOL_NAMES, hasEnvBlockInMessages } from "../identity.ts";
import type { EgressPool, Route, RouteLease } from "../pool/pool.ts";
import { retryAfterFromHeader } from "../pool/pool.ts";
import type { Logger } from "../util/log.ts";
import { GatewayError, rateLimited, upstreamError } from "../util/errors.ts";
import { egressScopedCreatedAt, mintProjectId, mintSessionId, shortHash } from "../util/ids.ts";
import { nextUtcMidnight, parseRetryAfterHeader } from "../util/text.ts";
import { parseChatStream, UpstreamStreamError } from "./stream.ts";
import type { TokenUsage, UpstreamCallOptions, UpstreamEvent, UpstreamRequest } from "./types.ts";
import { EMPTY_USAGE } from "./types.ts";

export interface UpstreamMeta {
  routeId: string | null;
  status: number | null;
  attempts: number;
  quotaExhausted: boolean;
}

interface ParsedError {
  message: string;
  type: string | null;
  quota: boolean;
}

function parseErrorBody(text: string): ParsedError {
  try {
    const json = JSON.parse(text) as Record<string, any>;
    const err = json.error && typeof json.error === "object" ? json.error : json;
    const message = String(err.message ?? json.message ?? text);
    const type = typeof err.type === "string" ? err.type : null;
    const quota = /FreeUsageLimitError|GoUsageLimitError|Free usage limit/i.test(text);
    return { message, type, quota };
  } catch {
    return {
      message: text.slice(0, 800) || "upstream request failed",
      type: null,
      quota: /FreeUsageLimitError|GoUsageLimitError|Free usage limit/i.test(text),
    };
  }
}

function proxyOption(url: string | null): any {
  if (!url) return false;
  return { url, respectNoProxy: false };
}

function cancelledError(): GatewayError {
  return new GatewayError({ status: 499, type: "api_error", message: "Request cancelled", code: "cancelled" });
}

const GATE_MIDNIGHT_TOLERANCE_MS = 5_000;
const GATE_RETRY_BACKOFF_MS = 15_000;
const MAX_CONSECUTIVE_QUOTA_HITS = 4;

/**
 * Check whether the actual outgoing upstream request body carries both an
 * `<env>` block (`Working directory:`) and the 5 OpenCode core tool schemas,
 * regardless of whether they came from gateway injection or the client itself.
 */
export function bodyHasCliFingerprint(body: Record<string, unknown>): boolean {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!hasEnvBlockInMessages(messages as any)) return false;
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const names = new Set<string>();
  for (const t of tools) {
    const fn = t && typeof t === "object" ? (t as Record<string, any>).function : null;
    if (fn && typeof fn.name === "string") names.add(fn.name);
  }
  for (const required of CORE_TOOL_NAMES) {
    if (!names.has(required)) return false;
  }
  return true;
}

/**
 * Upstream's free-tier runtime gate emits a synthetic `429 FreeUsageLimitError`
 * whose `Retry-After` equals the exact remaining seconds until UTC 00:00:00
 * (0s jitter), whereas real per-IP quota exhaustion carries deterministic
 * per-IP jitter past UTC midnight. Only evaluate when the header is explicitly
 * present so missing headers do not falsely trigger gate detection.
 */
export function isExactMidnightGate429(
  rawRetryAfter: string | null,
  retryAfterMs: number,
  quota: boolean,
  now = Date.now(),
): boolean {
  if (!quota || !rawRetryAfter || !rawRetryAfter.trim()) return false;
  // Require a valid parsed header; malformed Retry-After must not fall back to
  // UTC midnight and falsely trip midnight-gate detection.
  const parsed = parseRetryAfterHeader(rawRetryAfter, now);
  if (parsed === null) return false;
  const msToMidnight = Math.max(0, nextUtcMidnight(now) - now);
  return (
    msToMidnight > GATE_MIDNIGHT_TOLERANCE_MS &&
    Math.abs(parsed - msToMidnight) <= GATE_MIDNIGHT_TOLERANCE_MS &&
    Math.abs(retryAfterMs - msToMidnight) <= GATE_MIDNIGHT_TOLERANCE_MS
  );
}

export class UpstreamRunner {
  private static readonly MAX_SESSION_EPOCHS = 4096;
  private readonly sessionEpochs = new Map<string, { epoch: number; used: boolean }>();

  constructor(
    private cfg: Config,
    private readonly pool: EgressPool,
    private readonly log: Logger,
  ) {}

  setConfig(cfg: Config): void {
    this.cfg = cfg;
  }

  private getSessionEpochState(key: string): { epoch: number; used: boolean } {
    return this.sessionEpochs.get(key) ?? { epoch: 0, used: false };
  }

  private markSessionEpochUsed(key: string, epoch: number): void {
    this.sessionEpochs.delete(key);
    this.sessionEpochs.set(key, { epoch, used: true });
    if (this.sessionEpochs.size > UpstreamRunner.MAX_SESSION_EPOCHS) {
      const oldest = this.sessionEpochs.keys().next().value;
      if (oldest !== undefined) this.sessionEpochs.delete(oldest);
    }
  }

  private rotateSessionEpoch(key: string, fromEpoch: number): number {
    const nextEpoch = Math.max((this.sessionEpochs.get(key)?.epoch ?? 0) + 1, fromEpoch + 1);
    this.sessionEpochs.delete(key);
    this.sessionEpochs.set(key, { epoch: nextEpoch, used: false });
    if (this.sessionEpochs.size > UpstreamRunner.MAX_SESSION_EPOCHS) {
      const oldest = this.sessionEpochs.keys().next().value;
      if (oldest !== undefined) this.sessionEpochs.delete(oldest);
    }
    return nextEpoch;
  }

  async *stream(
    req: UpstreamRequest,
    opts: UpstreamCallOptions & { meta?: UpstreamMeta },
  ): AsyncGenerator<UpstreamEvent> {
    if (opts.signal?.aborted) throw cancelledError();
    const meta: UpstreamMeta =
      opts.meta ?? { routeId: null, status: null, attempts: 0, quotaExhausted: false };
    const allowQuotaFailover = opts.allowQuotaFailover ?? this.cfg.quotaFailover;
    const maxAttempts = Math.max(1, opts.attempts ?? this.cfg.maxAttempts);
    const maxTotalAttempts = Math.max(maxAttempts, this.pool.routeCount);
    let extraRotationBudget = 0;
    const exclude = new Set<string>();
    const rotatedRoutes = new Set<string>();
    const allQuotaHits: Array<{ route: Route; egressId: string }> = [];
    const activeQuotaHits: Array<{ route: Route; egressId: string }> = [];
    const midnightGateEgressIds = new Set<string>();
    const deferredQuotaRoutes: Route[] = [];
    let country = opts.country;
    let errorFailures = 0;
    let lastError: GatewayError | null = null;
    let emittedAny = false;

    const flushDeferredAffinities = () => {
      for (const r of deferredQuotaRoutes) {
        this.pool.clearAffinitiesForEgress(r);
      }
      deferredQuotaRoutes.length = 0;
    };

    try {
      for (let attempt = 0; attempt < maxTotalAttempts + extraRotationBudget; attempt++) {
        if (opts.signal?.aborted) throw cancelledError();
        meta.attempts = attempt + 1;
        let lease: RouteLease;
        try {
          lease = await this.pool.acquire({
            sessionKey: opts.sessionKey,
            requestedModel: opts.model,
            country,
            allowQuotaFailover,
            exclude,
            signal: opts.signal,
          });
        } catch (err) {
          if (err instanceof GatewayError) throw err;
          throw upstreamError(err instanceof Error ? err.message : String(err), 503);
        }

        const route = lease.route;
        country = route.country ?? country;
        const lowUsageActive = this.pool.isLowUsageActive(route);
        meta.routeId = route.id;
        exclude.add(route.id);

        const ctrl = new AbortController();
        let usage: TokenUsage = { ...EMPTY_USAGE };
        let released = false;
        let headersReceived = false;
        const release = (result: Parameters<RouteLease["release"]>[0]) => {
          if (released) return;
          released = true;
          lease.release(result);
        };

        const onClientAbort = () => ctrl.abort();
        opts.signal?.addEventListener("abort", onClientAbort, { once: true });
        if (opts.signal?.aborted) ctrl.abort();

        const headerTimer = setTimeout(() => ctrl.abort(new Error("upstream header timeout")), req.headerTimeoutMs);
        const totalTimer = setTimeout(() => ctrl.abort(new Error("upstream total timeout")), req.totalTimeoutMs);

        try {
          const fetchStart = Date.now();
          const apiKey = req.apiKey.trim() || "public";
          // Scope upstream session/project identity and creation timestamp to the
          // latched egress identity scope so failover retries and route migrations
          // never replay the same session, millisecond prefix, project, or trace
          // across two different exit IPs, while keeping multi-turn conversations
          // stable even if a route's first probe finishes mid-conversation.
          const egressScope =
            route.identityScope ??
            (route.identityScope =
              route.egressKey ?? (route.url ? `url:${shortHash("egress-url", route.url)}` : "direct"));
          const egressEpochKey = `${opts.sessionKey}:${egressScope}`;
          const epochState = this.getSessionEpochState(egressEpochKey);
          const scopeSeed =
            epochState.epoch === 0 ? egressEpochKey : `${egressEpochKey}:ep${epochState.epoch}`;
          const sessionCreatedAt = egressScopedCreatedAt(req.sessionCreatedAt, scopeSeed);
          const attemptSessionId = mintSessionId(scopeSeed, sessionCreatedAt);
          const attemptProjectId = mintProjectId(`${req.projectId}:${egressScope}`);
          const attemptHeaders: Record<string, string> = {
            ...(req as any).headers,
            authorization: `Bearer ${apiKey}`,
            "user-agent": req.userAgent,
            ...buildUpstreamIdentityHeaders(attemptSessionId, attemptProjectId),
          };
          const res = await fetch(`${req.baseUrl}/chat/completions`, {
            method: "POST",
            headers: attemptHeaders,
            body: JSON.stringify(req.body),
            proxy: proxyOption(route.url),
            signal: ctrl.signal,
          } as any);
          headersReceived = true;
          const headerLatencyMs = Math.max(1, Date.now() - fetchStart);
          clearTimeout(headerTimer);
          meta.status = res.status;

          if (res.status === 429) {
            const text = await res.text().catch(() => "");
            const parsed = parseErrorBody(text);
            const rawRetryAfter = res.headers.get("retry-after");
            const now = Date.now();
            const parsedRetryAfterMs = parseRetryAfterHeader(rawRetryAfter, now);
            const retryAfterMs =
              parsedRetryAfterMs !== null
                ? parsedRetryAfterMs
                : !parsed.quota
                  ? 15_000
                  : retryAfterFromHeader(rawRetryAfter);
            const isFreeTier = apiKey === "public" && parsed.type !== "GoUsageLimitError";
            const exactMidnightGate =
              isFreeTier &&
              parsedRetryAfterMs !== null &&
              isExactMidnightGate429(rawRetryAfter, retryAfterMs, parsed.quota, now);
            const hasPayloadFields = Array.isArray(req.body?.messages) || Array.isArray(req.body?.tools);
            const fingerprintIncomplete = hasPayloadFields
              ? !bodyHasCliFingerprint(req.body)
              : !this.cfg.injectEnvBlock || !this.cfg.injectCoreTools;
            meta.quotaExhausted = parsed.quota && !exactMidnightGate;
            const canFailover =
              (!parsed.quota || allowQuotaFailover) &&
              attempt < maxTotalAttempts + extraRotationBudget - 1 &&
              this.pool.hasAlternative(opts.sessionKey, exclude, undefined, true);

            if (exactMidnightGate) {
              const egressId = route.egressKey ?? route.id;
              midnightGateEgressIds.add(egressId);
              release({
                ok: false,
                status: 429,
                gateRejected: true,
                error: parsed.message,
              });
              if (fingerprintIncomplete || midnightGateEgressIds.size >= 2 || !canFailover) {
                this.log.warn(
                  "suspected upstream runtime gate 429 (exact UTC midnight retry-after); halting failover without blocking egress",
                  {
                    route: route.id,
                    hits: midnightGateEgressIds.size,
                    fingerprintIncomplete,
                    session: opts.sessionKey,
                    retryAfterMs,
                  },
                );
                throw new GatewayError({
                  status: 429,
                  type: "rate_limit_error",
                  code: "free_tier_gate_429",
                  retryAfterMs: GATE_RETRY_BACKOFF_MS,
                  message: fingerprintIncomplete
                    ? `${parsed.message} (suspected upstream runtime gate rejection: request missing <env> or core tools)`
                    : parsed.message,
                });
              }
              if (country && !this.pool.hasAlternative(opts.sessionKey, exclude, country)) {
                country = null;
              }
              this.log.warn(
                "exact UTC midnight 429 on first route; probing one alternate egress before declaring gate rejection",
                {
                  route: route.id,
                  attempt: attempt + 1,
                  session: opts.sessionKey,
                  retryAfterMs,
                },
              );
              continue;
            }

            // OpenCode enforces a rolling per-`x-opencode-session` token budget
            // (~1h Retry-After) long before an exit IP itself is exhausted. When a
            // session ID that has already served >=1 successful turn hits a quota
            // 429, rotate to a fresh session epoch and retry ONCE on the same exit
            // IP without blocking or unpinning the egress.
            if (parsed.quota && isFreeTier && epochState.used && !rotatedRoutes.has(route.id)) {
              const nextEpoch = this.rotateSessionEpoch(egressEpochKey, epochState.epoch);
              rotatedRoutes.add(route.id);
              extraRotationBudget++;
              exclude.delete(route.id);
              release({
                ok: false,
                status: 429,
                gateRejected: true,
                error: "rotating exhausted upstream session id",
              });
              this.log.info("upstream session quota 429; rotating session id on same egress", {
                route: route.id,
                session: opts.sessionKey,
                epoch: nextEpoch,
                retryAfterMs,
              });
              continue;
            }

            const deferClear = parsed.quota;
            release({
              ok: false,
              status: 429,
              retryAfterMs,
              quotaExhausted: parsed.quota,
              deferClearAffinities: deferClear,
              error: parsed.message,
            });
            if (deferClear) {
              deferredQuotaRoutes.push(route);
            }
            lastError = rateLimited(parsed.message, retryAfterMs);
            if (parsed.quota) {
              const egressId = route.egressKey ?? route.id;
              if (!allQuotaHits.some((h) => h.egressId === egressId)) {
                allQuotaHits.push({ route, egressId });
              }
              if (lowUsageActive && !activeQuotaHits.some((h) => h.egressId === egressId)) {
                activeQuotaHits.push({ route, egressId });
              }
              // Trip anti-poisoning when either 2 proven low-usage active IPs
              // OR 4 distinct egress IPs in a row return FreeUsageLimitError for
              // the same request. Revert EVERY egress blocked during this request
              // to a short cooldown so one refused request cannot poison the pool.
              if (activeQuotaHits.length >= 2 || allQuotaHits.length >= MAX_CONSECUTIVE_QUOTA_HITS) {
                deferredQuotaRoutes.length = 0;
                for (const hit of allQuotaHits) {
                  this.pool.revertQuotaBlockToCooldown(hit.route);
                }
                this.log.warn("consecutive quota 429s across egress IPs; reverting blocks to cooldown", {
                  reason: activeQuotaHits.length >= 2 ? "active_egresses" : "max_consecutive_hits",
                  routes: allQuotaHits.map((h) => h.route.id),
                  session: opts.sessionKey,
                });
                throw rateLimited(parsed.message, this.cfg.quarantineMs);
              }
            }
            if (canFailover) {
              // Either this IP hit its daily cap or returned a rate-limit 429
              // (15s cooldown). Fail over to the next lowest-latency available
              // egress instead of returning 429 while other routes remain usable.
              this.pool.clearSessionAffinity(opts.sessionKey);
              if (country && !this.pool.hasAlternative(opts.sessionKey, exclude, country)) {
                country = null;
              }
              this.log.warn(
                parsed.quota ? "quota 429; failing over to another egress" : "rate-limit 429; failing over to another egress",
                {
                  route: route.id,
                  attempt: attempt + 1,
                  session: opts.sessionKey,
                  retryAfterMs,
                },
              );
              continue;
            }
            throw lastError;
          }

          if (!res.ok) {
            const text = await res.text().catch(() => "");
            const parsed = parseErrorBody(text);
            release({ ok: false, status: res.status, error: parsed.message });
            if (res.status >= 500) {
              errorFailures++;
              lastError = upstreamError(parsed.message, 502);
              if (errorFailures < maxAttempts && this.pool.hasAlternative(opts.sessionKey, exclude, undefined, true)) {
                this.pool.clearSessionAffinity(opts.sessionKey);
                if (country && !this.pool.hasAlternative(opts.sessionKey, exclude, country)) {
                  country = null;
                }
                continue;
              }
              throw lastError;
            }
            if (res.status === 403 && /FreeTierError|only be used from within OpenCode/i.test(text)) {
              throw new GatewayError({
                status: 403,
                type: "permission_error",
                message:
                  "Upstream rejected the client fingerprint (FreeTierError). The gateway needs a current OpenCode version/identity; see docs/ANTI-FLAG.md.",
                code: "free_tier_gate",
              });
            }
            if (res.status === 400 || res.status === 404 || res.status === 422) {
              throw new GatewayError({
                status: res.status,
                type: "invalid_request_error",
                message: parsed.message,
                code: parsed.type ?? "upstream_rejected",
              });
            }
            throw upstreamError(parsed.message, res.status === 401 ? 401 : 502);
          }

          this.markSessionEpochUsed(egressEpochKey, epochState.epoch);

          let streamError: string | null = null;
          let streamErrorStatus: number | undefined;
          let shouldFailoverInBand429 = false;
          let streamFailed = false;
          let streamFailureMessage: string | null = null;
          let streamCompleted = false;
          let streamCountQuota = false;
          let emittedContent = false;
          try {
            for await (const ev of parseChatStream(res, {
              signal: ctrl.signal,
              chunkTimeoutMs: req.chunkTimeoutMs,
              totalTimeoutMs: req.totalTimeoutMs,
              abort: () => ctrl.abort(),
            })) {
              if (ev.type === "usage") usage = ev.usage;
              if (ev.type === "error") {
                streamError = ev.message;
                streamErrorStatus = ev.status;
                if (
                  ev.status === 429 &&
                  !emittedAny &&
                  attempt < maxTotalAttempts - 1 &&
                  this.pool.hasAlternative(opts.sessionKey, exclude, undefined, true)
                ) {
                  shouldFailoverInBand429 = true;
                  break;
                }
              }
              if (ev.type === "text" || ev.type === "reasoning" || ev.type === "tool_start") {
                emittedContent = true;
              }
              emittedAny = true;
              yield ev;
            }
            streamCompleted = true;
          } catch (err) {
            // A 200 followed by HTML, a truncated SSE body, or a broken transport
            // is not a successful completion. Quarantine the egress so the next
            // request can fail over instead of reusing a broken proxy.
            streamFailed = true;
            streamFailureMessage = err instanceof Error ? err.message : String(err);
            streamCountQuota =
              err instanceof UpstreamStreamError ? err.countQuota : headersReceived;
            throw err;
          } finally {
            if (streamFailed) {
              release({
                ok: false,
                status: opts.signal?.aborted ? 499 : 0,
                countQuota: streamCountQuota,
                error: streamFailureMessage ?? "upstream stream failed",
              });
            } else if (streamError && !emittedContent) {
              if (!streamCompleted) ctrl.abort();
              const resolvedStatus = streamErrorStatus ?? 502;
              release({
                ok: false,
                status: resolvedStatus,
                countQuota: false,
                // In-band SSE 429s lack HTTP Retry-After and gate-detection signals;
                // never midnight-block an egress from an unverified in-band 429.
                ...(resolvedStatus === 429
                  ? { quotaExhausted: false, retryAfterMs: 15_000 }
                  : {}),
                error: streamError,
              });
            } else if (!streamCompleted && !streamError) {
              ctrl.abort();
              release({
                ok: false,
                status: 499,
                countQuota: headersReceived,
                error: "stream aborted by consumer",
              });
            } else {
              if (!streamCompleted) ctrl.abort();
              // The upstream counts a 200 as soon as headers arrive, even if the
              // client disconnects or the stream is truncated.
              release({
                ok: true,
                status: 200,
                usage,
                latencyMs: headerLatencyMs,
                error: streamError ?? undefined,
              });
            }
          }
          if (shouldFailoverInBand429) {
            this.pool.clearSessionAffinity(opts.sessionKey);
            if (country && !this.pool.hasAlternative(opts.sessionKey, exclude, country)) {
              country = null;
            }
            this.log.warn("in-band 429 before content; failing over to another egress", {
              route: route.id,
              attempt: attempt + 1,
              session: opts.sessionKey,
            });
            continue;
          }
          return;
        } catch (err) {
          if (err instanceof GatewayError) throw err;
          const message = err instanceof Error ? err.message : String(err);
          const aborted = ctrl.signal.aborted || opts.signal?.aborted;
          release({
            ok: false,
            status: aborted && opts.signal?.aborted ? 499 : 0,
            error: aborted ? "client or gateway aborted the request" : message,
          });
          if (aborted && opts.signal?.aborted) {
            throw cancelledError();
          }
          errorFailures++;
          lastError = upstreamError(
            headersReceived ? `upstream stream failed: ${message}` : `upstream connection failed: ${message}`,
            502,
          );
          if (!emittedAny && errorFailures < maxAttempts && this.pool.hasAlternative(opts.sessionKey, exclude, undefined, true)) {
            this.pool.clearSessionAffinity(opts.sessionKey);
            if (country && !this.pool.hasAlternative(opts.sessionKey, exclude, country)) {
              country = null;
            }
            this.log.warn("upstream attempt failed; trying another egress", {
              route: route.id,
              attempt: attempt + 1,
              error: message,
            });
            continue;
          }
          throw lastError;
        } finally {
          clearTimeout(headerTimer);
          clearTimeout(totalTimer);
          opts.signal?.removeEventListener("abort", onClientAbort);
          if (!released) release({ ok: false, status: 499, error: "request abandoned" });
        }
      }

      throw lastError ?? upstreamError("All upstream attempts failed", 502);
    } finally {
      flushDeferredAffinities();
    }
  }
}
