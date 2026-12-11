import type { Config } from "../config.ts";
import type { EgressPool, Route, RouteLease } from "../pool/pool.ts";
import { retryAfterFromHeader } from "../pool/pool.ts";
import type { Logger } from "../util/log.ts";
import { GatewayError, rateLimited, upstreamError } from "../util/errors.ts";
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

export class UpstreamRunner {
  constructor(
    private readonly cfg: Config,
    private readonly pool: EgressPool,
    private readonly log: Logger,
  ) {}

  async *stream(
    req: UpstreamRequest,
    opts: UpstreamCallOptions & { meta?: UpstreamMeta },
  ): AsyncGenerator<UpstreamEvent> {
    const meta: UpstreamMeta =
      opts.meta ?? { routeId: null, status: null, attempts: 0, quotaExhausted: false };
    const allowQuotaFailover = opts.allowQuotaFailover ?? this.cfg.quotaFailover;
    const maxAttempts = Math.max(1, opts.attempts ?? this.cfg.maxAttempts);
    const maxTotalAttempts = Math.max(maxAttempts, this.pool.routeCount);
    const exclude = new Set<string>();
    const activeQuotaHits: Array<{ route: Route; egressId: string }> = [];
    let country = opts.country;
    let errorFailures = 0;
    let lastError: GatewayError | null = null;
    let emittedAny = false;

    for (let attempt = 0; attempt < maxTotalAttempts; attempt++) {
      meta.attempts = attempt + 1;
      let lease: RouteLease;
      try {
        lease = await this.pool.acquire({
          sessionKey: opts.sessionKey,
          requestedModel: opts.model,
          country,
          allowQuotaFailover,
          exclude,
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
        const res = await fetch(`${req.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            ...(req as any).headers,
            authorization: `Bearer ${req.apiKey}`,
            "user-agent": req.userAgent,
          },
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
          const retryAfterMs =
            !parsed.quota && !rawRetryAfter ? 15_000 : retryAfterFromHeader(rawRetryAfter);
          meta.quotaExhausted = parsed.quota;
          release({
            ok: false,
            status: 429,
            retryAfterMs,
            quotaExhausted: parsed.quota,
            error: parsed.message,
          });
          lastError = rateLimited(parsed.message, retryAfterMs);
          if (parsed.quota) {
            if (lowUsageActive) {
              const egressId = route.egressKey ?? route.id;
              if (!activeQuotaHits.some((h) => h.egressId === egressId)) {
                activeQuotaHits.push({ route, egressId });
              }
            }
            // If two proven low-usage active IPs both return FreeUsageLimitError
            // for the same request, the upstream is almost certainly rejecting
            // the request fingerprint/session rather than actual per-IP quotas.
            // Revert both midnight blocks to short cooldowns and stop failing
            // over so one bad request cannot poison the entire pool.
            if (activeQuotaHits.length >= 2) {
              for (const hit of activeQuotaHits) {
                this.pool.revertQuotaBlockToCooldown(hit.route);
              }
              this.log.warn("consecutive quota 429s across active egress IPs; reverting midnight blocks to cooldown", {
                routes: activeQuotaHits.map((h) => h.route.id),
                session: opts.sessionKey,
              });
              throw rateLimited(parsed.message, this.cfg.quarantineMs);
            }
          }
          if (
            allowQuotaFailover &&
            attempt < maxTotalAttempts - 1 &&
            this.pool.hasAlternative(opts.sessionKey, exclude)
          ) {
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
            if (errorFailures < maxAttempts && this.pool.hasAlternative(opts.sessionKey, exclude)) {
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

        let streamError: string | null = null;
        let streamFailed = false;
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
            if (ev.type === "error") streamError = ev.message;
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
          streamCountQuota =
            err instanceof UpstreamStreamError ? err.countQuota : headersReceived;
          throw err;
        } finally {
          if (streamFailed) {
            release({
              ok: false,
              status: opts.signal?.aborted ? 499 : 0,
              countQuota: streamCountQuota,
              error: "upstream stream failed",
            });
          } else if (streamError && !emittedContent) {
            if (!streamCompleted) ctrl.abort();
            release({
              ok: false,
              status: 502,
              countQuota: false,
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
          throw new GatewayError({ status: 499, type: "api_error", message: "Request cancelled", code: "cancelled" });
        }
        errorFailures++;
        lastError = upstreamError(
          headersReceived ? `upstream stream failed: ${message}` : `upstream connection failed: ${message}`,
          502,
        );
        if (!emittedAny && errorFailures < maxAttempts && this.pool.hasAlternative(opts.sessionKey, exclude)) {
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
  }
}
