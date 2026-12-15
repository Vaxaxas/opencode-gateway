import type { Config, ProxyConfig } from "../config.ts";
import { DIRECT_ROUTE_ID, maskedProxy } from "../config.ts";
import type { Store } from "../store.ts";
import { shortHash } from "../util/ids.ts";
import type { Logger } from "../util/log.ts";
import { nextUtcMidnight, retryAfterToMs, sleep, utcDay } from "../util/text.ts";
import { GatewayError, rateLimited, upstreamError } from "../util/errors.ts";
import type { TokenUsage } from "../upstream/types.ts";
import { AffinityManager } from "./affinity.ts";
import { RouteProber } from "./prober.ts";
import {
  candidatePool,
  classifyWait,
  hasUsableAlternative,
  isRouteUsable,
  pickCandidate,
  pruneRpmWindow,
  scoreRoute,
  updateEwmaLatency,
  type BlockInfo,
} from "./strategy.ts";
import {
  LOW_USAGE_ACTIVE_THRESHOLD,
  QUOTA_EXHAUSTED_CODE,
  RouteLease,
  type AcquireOptions,
  type LeaseReleaser,
  type LeaseResult,
  type Route,
  type RouteHealth,
  type UsableCheck,
} from "./types.ts";

export {
  QUOTA_EXHAUSTED_CODE,
  RouteLease,
  type AcquireOptions,
  type LeaseResult,
  type Route,
  type RouteHealth,
} from "./types.ts";

function cancelledGatewayError(): GatewayError {
  return new GatewayError({ status: 499, type: "api_error", message: "Request cancelled", code: "cancelled" });
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw cancelledGatewayError();
  if (!signal) {
    await sleep(ms);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelledGatewayError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class EgressPool implements LeaseReleaser {
  private routes: Route[] = [];
  private readonly affinity: AffinityManager;
  private readonly prober: RouteProber;

  constructor(
    private cfg: Config,
    private readonly store: Store,
    private readonly log: Logger,
  ) {
    this.affinity = new AffinityManager(store);
    this.prober = new RouteProber(cfg, store, log, () => this.routes, () => this.isReady);
    this.loadRoutes();
  }

  setConfig(cfg: Config): void {
    this.cfg = cfg;
    this.prober.setConfig(cfg);
  }

  private loadRoutes(): void {
    const saved = new Map(this.store.loadRouteStates().map((s) => [s.routeId, s]));
    const next: Route[] = [];
    const push = (
      id: string,
      url: string | null,
      label: string,
      country: string | null,
      tier = 1,
    ) => {
      const state = saved.get(id);
      const urlHash = shortHash("egress-url", url ?? "direct");
      // Only trust persisted route state when its url_hash matches (or is null
      // on legacy rows prior to migration), so reusing a route_id with a new
      // proxy URL never inherits the old IP's egressKey, identityScope, or health.
      const trusted = state && (state.urlHash == null || state.urlHash === urlHash) ? state : undefined;
      next.push({
        id,
        url,
        label,
        tier: Math.max(1, Math.floor(tier)),
        configuredCountry: country,
        egressIp: trusted?.egressIp ?? null,
        egressKey: trusted?.egressKey ?? null,
        identityScope: trusted?.egressKey ?? null,
        country: trusted?.country?.toUpperCase() ?? country,
        latencyMs: trusted?.latencyMs ?? null,
        ewmaLatencyMs: trusted?.latencyMs ?? null,
        health:
          trusted?.healthy === 1
            ? "healthy"
            : trusted?.healthy === 0 && trusted?.checkedAt && this.cfg.probeIntervalMs > 0
              ? "unhealthy"
              : "unknown",
        failures: 0,
        probeFailures: 0,
        halfOpenInFlight: false,
        lastSuccessAt: 0,
        cooldownUntil: 0,
        cooldownReason: null,
        quotaUntil: 0,
        active: 0,
        lastRequestAt: 0,
        lastProbeAt: trusted?.checkedAt ?? 0,
        lastError: trusted?.lastError ?? null,
        rpm: [],
      });
    };

    if (this.cfg.egressMode !== "proxy_only") {
      push(DIRECT_ROUTE_ID, null, "direct", null, 1);
    }
    for (const p of this.cfg.proxies) {
      push(p.id, p.url, p.label, p.country ?? null, p.tier ?? 1);
    }

    this.routes = next;
    this.affinity.loadFromStore(next, (r) => this.isQuotaBlocked(r));
    const counts = this.store.affinityCounts();
    this.log.info("egress routes loaded", {
      routes: this.routes.length,
      proxies: this.routes.filter((r) => r.url).length,
      direct: this.routes.some((r) => !r.url),
      affinitySessions: Object.values(counts).reduce((a, b) => a + b, 0),
    });
  }

  reload(proxies: ProxyConfig[], mode: Config["egressMode"], allowDirect: boolean): void {
    const previous = new Map(this.routes.map((r) => [r.url ?? "direct", r]));
    this.cfg = { ...this.cfg, proxies, egressMode: mode, allowDirect };
    this.prober.setConfig(this.cfg);
    const saved = new Map(this.store.loadRouteStates().map((s) => [s.routeId, s]));
    const next: Route[] = [];
    const push = (
      id: string,
      url: string | null,
      label: string,
      country: string | null,
      tier = 1,
    ) => {
      const old = previous.get(url ?? "direct");
      const state = saved.get(id);
      const urlHash = shortHash("egress-url", url ?? "direct");
      const trusted = state && (state.urlHash == null || state.urlHash === urlHash) ? state : undefined;
      const normTier = Math.max(1, Math.floor(tier));
      if (old) {
        old.id = id;
        old.label = label;
        old.tier = normTier;
        if (old.configuredCountry !== country) {
          if (!old.egressIp) old.country = country?.toUpperCase() ?? null;
          old.configuredCountry = country;
        }
        next.push(old);
        return;
      }
      next.push({
        id,
        url,
        label,
        tier: normTier,
        configuredCountry: country,
        egressIp: trusted?.egressIp ?? null,
        egressKey: trusted?.egressKey ?? null,
        identityScope: trusted?.egressKey ?? null,
        country: trusted?.country?.toUpperCase() ?? country,
        latencyMs: trusted?.latencyMs ?? null,
        ewmaLatencyMs: trusted?.latencyMs ?? null,
        health: "unknown",
        failures: 0,
        probeFailures: 0,
        halfOpenInFlight: false,
        lastSuccessAt: 0,
        cooldownUntil: 0,
        cooldownReason: null,
        quotaUntil: 0,
        active: 0,
        lastRequestAt: 0,
        lastProbeAt: 0,
        lastError: null,
        rpm: [],
      });
    };
    if (mode !== "proxy_only") push(DIRECT_ROUTE_ID, null, "direct", null, 1);
    for (const p of proxies) push(p.id, p.url, p.label, p.country ?? null, p.tier ?? 1);
    this.routes = next;
    this.affinity.pruneInvalid(next, (r) => this.isQuotaBlocked(r));
    this.log.info("egress routes reloaded", { routes: next.length });
    if (this.cfg.probeIntervalMs > 0) void this.prober.probeAll();
  }

  start(): void {
    this.prober.start();
  }

  stop(): void {
    this.prober.stop();
  }

  async drain(timeoutMs = 5_000): Promise<void> {
    await this.prober.drain(timeoutMs);
  }

  get isReady(): boolean {
    const activePool = this.routes.filter((r) => {
      if (this.cfg.egressMode === "direct") return !r.url;
      if (this.cfg.egressMode === "proxy_only") return !!r.url;
      if (!this.cfg.allowDirect) return !!r.url;
      return true;
    });
    if (activePool.length === 0) return false;
    if (this.cfg.probeIntervalMs <= 0) return activePool.some((r) => r.health !== "unhealthy");
    return (
      (this.prober.lastProbePass > 0 || activePool.some((r) => r.health === "healthy")) &&
      activePool.some((r) => r.health !== "unhealthy")
    );
  }

  get routeCount(): number {
    return this.routes.length;
  }

  list(): Route[] {
    return this.routes;
  }

  /** Return proxy URLs ordered by health, tier, and smoothed latency. */
  preferredProxyUrls(): string[] {
    const proxies = this.routes.filter((r) => !!r.url);
    if (proxies.length === 0) return [];
    const usable = proxies.filter((r) => r.health !== "unhealthy");
    const candidates = usable.length > 0 ? usable : proxies;
    const rank = (h: RouteHealth) => (h === "healthy" ? 0 : h === "unknown" ? 1 : 2);
    return candidates
      .slice()
      .sort((a, b) => {
        const hr = rank(a.health) - rank(b.health);
        if (hr !== 0) return hr;
        if (a.tier !== b.tier) return a.tier - b.tier;
        return (a.ewmaLatencyMs ?? a.latencyMs ?? 1000) - (b.ewmaLatencyMs ?? b.latencyMs ?? 1000);
      })
      .map((r) => r.url!);
  }

  async probeAll(): Promise<void> {
    await this.prober.probeAll();
  }

  async waitForReady(maxMs = 20_000): Promise<boolean> {
    return this.prober.waitForReady(maxMs);
  }

  private quotaKey(route: Route): string {
    return route.egressKey ?? `route:${route.id}`;
  }

  private quotaBlockedUntil(route: Route, now = Date.now()): number {
    const row = this.store.getQuota(this.quotaKey(route), utcDay(now));
    const stored = row?.blockedUntil && row.blockedUntil > now ? row.blockedUntil : 0;
    const mem = route.quotaUntil > now ? route.quotaUntil : 0;
    return Math.max(stored, mem);
  }

  private isQuotaBlocked(route: Route, now = Date.now()): boolean {
    return this.quotaBlockedUntil(route, now) > now;
  }

  private isUsable(route: Route, opts: AcquireOptions, isPinned = false, now = Date.now()): UsableCheck {
    return isRouteUsable(route, {
      cfg: this.cfg,
      now,
      isPinned,
      quotaBlockedUntil: this.quotaBlockedUntil(route, now),
      sessionCount: isPinned ? 0 : this.affinity.sessionCountFor(route, opts.sessionKey, now),
      sameIpSessionCount: isPinned
        ? 0
        : this.affinity.sessionsOnSameIp(route, this.routes, opts.sessionKey, now),
    });
  }

  private scoreFor(
    route: Route,
    opts: AcquireOptions,
    now: number,
    extra: { isHalfOpen: boolean; needsEviction: boolean; oldestIdleMs?: number },
  ): number {
    const requestsToday = this.store.getQuota(this.quotaKey(route), utcDay(now))?.requests ?? 0;
    return scoreRoute(
      {
        tier: route.tier,
        sessions: this.affinity.sessionCountFor(route, opts.sessionKey, now),
        sameIpSessions: this.affinity.sessionsOnSameIp(route, this.routes, opts.sessionKey, now),
        active: route.active,
        rpm: pruneRpmWindow(route, now),
        requestsToday,
        ewmaLatencyMs: route.ewmaLatencyMs ?? route.latencyMs,
        health: route.health,
        failures: route.failures,
        probeFailures: route.probeFailures,
        isHalfOpen: extra.isHalfOpen,
        needsEviction: extra.needsEviction,
        oldestIdleMs: extra.oldestIdleMs,
      },
      {
        routeRpm: this.cfg.routeRpm,
      },
    );
  }

  /**
   * Reserve the route synchronously: active count, RPM slot, session affinity
   * and the minimum-gap timestamp all move before the caller can yield. The
   * caller sleeps afterwards, so a concurrent acquire cannot pass the same
   * limit checks and over-subscribe the egress.
   */
  private reserve(
    route: Route,
    opts: AcquireOptions,
    halfOpen = false,
  ): { lease: RouteLease; waitMs: number } {
    const now = Date.now();
    const at =
      this.cfg.minRequestGapMs > 0
        ? Math.max(now, route.lastRequestAt + this.cfg.minRequestGapMs)
        : now;
    const waitMs = Math.max(0, at - now);
    route.lastRequestAt = at;
    route.active++;
    route.rpm.push(now);
    if (halfOpen) route.halfOpenInFlight = true;
    else if (route.health === "unknown") route.health = "healthy";

    const movedFrom = this.affinity.reserveSession(opts.sessionKey, route, this.cfg.sessionTtlMs, now);
    if (movedFrom) {
      this.log.info("session moved to a new egress", {
        session: opts.sessionKey,
        from: movedFrom,
        to: route.id,
      });
    }
    return { lease: new RouteLease(this, route, opts.sessionKey, halfOpen), waitMs };
  }

  async acquire(opts: AcquireOptions): Promise<RouteLease> {
    if (opts.signal?.aborted) throw cancelledGatewayError();
    const allowQuotaFailover = opts.allowQuotaFailover ?? this.cfg.quotaFailover;
    try {
      return await this.acquireFrom(opts);
    } catch (err) {
      if (opts.signal?.aborted) throw cancelledGatewayError();
      // Never return 429 or 503 for a pinned country while another healthy,
      // uncooled route exists in another country (unless quota failover is off).
      if (
        err instanceof GatewayError &&
        (err.status === 503 || err.status === 429) &&
        !(err.code === QUOTA_EXHAUSTED_CODE && !allowQuotaFailover) &&
        this.cfg.lockCountry &&
        opts.country &&
        !opts.ignoreCountry
      ) {
        const hasCandidate = this.hasAlternative(opts.sessionKey, opts.exclude ?? new Set(), null, true);
        if (hasCandidate) {
          this.log.warn("country pin has no usable egress; failing over across countries", {
            session: opts.sessionKey,
            pinnedCountry: opts.country,
            reason: err.code ?? `status ${err.status}`,
          });
          this.clearSessionAffinity(opts.sessionKey);
          return this.acquireFrom({ ...opts, ignoreCountry: true });
        }
      }
      throw err;
    }
  }

  private async acquireFrom(opts: AcquireOptions): Promise<RouteLease> {
    if (opts.signal?.aborted) throw cancelledGatewayError();
    this.affinity.expire();
    const allowQuotaFailover = opts.allowQuotaFailover ?? this.cfg.quotaFailover;
    const storedAffinity = this.affinity.get(opts.sessionKey);
    let candidates = candidatePool(this.routes, opts, this.cfg);
    let quotaPinned = false;
    let pinnedDropReason: string | null = null;
    let pinnedDropWaitMs = 1000;
    const activeCountry = opts.ignoreCountry ? null : opts.country;

    if (storedAffinity) {
      const route = candidates.find((r) => r.id === storedAffinity.routeId);
      if (route) {
        const pinnedDeadline = Date.now() + this.cfg.acquireWaitMs;
        let concurrencyWaited = 0;
        const maxStickWait = Math.min(300, this.cfg.acquireWaitMs);
        while (true) {
          if (opts.signal?.aborted) throw cancelledGatewayError();
          const usable = this.isUsable(route, opts, true);
          if (usable.ok) {
            const reservation = this.reserve(route, opts, !!usable.halfOpen);
            if (reservation.waitMs > 0) await sleepAbortable(reservation.waitMs, opts.signal).catch((err) => {
              reservation.lease.release({ ok: false, status: 499 });
              throw err;
            });
            return reservation.lease;
          }
          const altExclude = new Set([...(opts.exclude ?? []), route.id]);
          if (usable.reason === "quota") {
            if (!allowQuotaFailover) {
              throw rateLimited(
                "The egress route for this session has exhausted its daily free-tier quota",
                usable.waitMs ?? Math.max(1000, nextUtcMidnight() - Date.now()),
                QUOTA_EXHAUSTED_CODE,
              );
            }
            this.log.warn("pinned egress hit its daily quota; moving this session", {
              session: opts.sessionKey,
              route: route.id,
              egress: route.egressIp,
              retryAfterMs: usable.waitMs,
            });
            this.clearSessionAffinity(opts.sessionKey);
            quotaPinned = true;
            pinnedDropReason = "quota";
            pinnedDropWaitMs = usable.waitMs ?? Math.max(1000, nextUtcMidnight() - Date.now());
            opts = { ...opts, exclude: altExclude };
            candidates = candidatePool(this.routes, opts, this.cfg);
            break;
          }
          if (usable.reason === "unhealthy" || usable.reason === "cooldown") {
            this.log.warn("pinned egress is unhealthy; moving this session", {
              session: opts.sessionKey,
              route: route.id,
              reason: usable.reason,
              error: route.lastError,
            });
            this.clearSessionAffinity(opts.sessionKey);
            pinnedDropReason =
              usable.reason === "cooldown" && route.cooldownReason === "rate_limit"
                ? "rate_limit"
                : usable.reason;
            pinnedDropWaitMs = usable.waitMs ?? this.cfg.quarantineMs;
            opts = { ...opts, exclude: altExclude };
            candidates = candidatePool(this.routes, opts, this.cfg);
            break;
          }
          if (usable.reason === "rpm" && this.hasAlternative(opts.sessionKey, altExclude, activeCountry)) {
            this.log.info("pinned egress hit RPM limit; moving session to another egress", {
              session: opts.sessionKey,
              route: route.id,
            });
            this.clearSessionAffinity(opts.sessionKey);
            pinnedDropReason = "rpm";
            pinnedDropWaitMs = usable.waitMs ?? 1000;
            opts = { ...opts, exclude: altExclude };
            candidates = candidatePool(this.routes, opts, this.cfg);
            break;
          }
          if (
            usable.reason === "concurrency" &&
            concurrencyWaited >= maxStickWait &&
            this.hasAlternative(opts.sessionKey, altExclude, activeCountry)
          ) {
            this.log.info("pinned egress is busy; moving session to another egress", {
              session: opts.sessionKey,
              route: route.id,
            });
            this.clearSessionAffinity(opts.sessionKey);
            pinnedDropReason = "concurrency";
            pinnedDropWaitMs = usable.waitMs ?? 250;
            opts = { ...opts, exclude: altExclude };
            candidates = candidatePool(this.routes, opts, this.cfg);
            break;
          }
          const sleepMs = classifyWait(
            [{ reason: usable.reason ?? "concurrency", waitMs: usable.waitMs }],
            pinnedDeadline - Date.now(),
          );
          if (sleepMs == null) {
            throw rateLimited(
              "The egress route for this session is at its concurrency or RPM limit",
              usable.waitMs ?? this.cfg.quarantineMs,
            );
          }
          await sleepAbortable(sleepMs, opts.signal);
          if (usable.reason === "concurrency") concurrencyWaited += sleepMs;
        }
      } else {
        const configured = this.routes.find((r) => r.id === storedAffinity.routeId);
        if (configured) {
          // The affinity points at an excluded route (retry) or a different
          // country after failover. Clear it and let selection choose cleanly.
          this.clearSessionAffinity(opts.sessionKey);
        } else if (!allowQuotaFailover) {
          throw upstreamError("The egress route pinned to this session is no longer configured", 503);
        } else {
          this.clearSessionAffinity(opts.sessionKey);
        }
      }
    }

    // Fail fast to 503 only when every candidate is genuinely broken
    // (unhealthy or error-quarantined, not rate-limit cooldown).
    if (
      candidates.length > 0 &&
      candidates.every((route) => {
        const usable = this.isUsable(route, opts, false);
        return (
          !usable.ok &&
          (usable.reason === "unhealthy" ||
            (usable.reason === "cooldown" &&
              route.cooldownReason !== "rate_limit" &&
              (usable.waitMs ?? Infinity) > this.cfg.acquireWaitMs))
        );
      })
    ) {
      throw new GatewayError({
        status: 503,
        type: "api_error",
        message: "All egress routes in the selected country are unhealthy",
        code: "no_egress_route",
      });
    }

    const deadline = Date.now() + this.cfg.acquireWaitMs;
    const hasProxy = candidates.some((r) => !!r.url);
    while (true) {
      if (opts.signal?.aborted) throw cancelledGatewayError();
      const now = Date.now();
      const scored: Array<{ route: Route; score: number; halfOpen: boolean }> = [];
      const blocks: BlockInfo[] = [];

      for (const route of candidates) {
        // In auto mode direct is a fallback, not a peer of the proxies. Using
        // the host IP while a proxy is available leaks the operator's IP and
        // spends its quota unnecessarily.
        if (hasProxy && !route.url) continue;
        const usable = this.isUsable(route, opts, false, now);
        if (usable.ok) {
          const score = this.scoreFor(route, opts, now, {
            isHalfOpen: !!usable.halfOpen,
            needsEviction: false,
          });
          scored.push({ route, score, halfOpen: !!usable.halfOpen });
        } else if (usable.reason) {
          blocks.push({ reason: usable.reason, waitMs: usable.waitMs });
        }
      }

      if (scored.length > 0) {
        const pick = pickCandidate(scored);
        const reservation = this.reserve(pick.route, opts, pick.halfOpen);
        if (reservation.waitMs > 0) {
          await sleepAbortable(reservation.waitMs, opts.signal).catch((err) => {
            reservation.lease.release({ ok: false, status: 499 });
            throw err;
          });
        }
        return reservation.lease;
      }

      // Balanced mode: if routes are only full due to idle session affinities
      // (zero active in-flight traffic and idle >= sessionIdleEvictMs), evict
      // the stalest victim instead of rejecting new conversations while quota
      // sits unused.
      if (this.cfg.isolationMode === "balanced" && this.cfg.sessionIdleEvictMs >= 0) {
        const evictable: Array<{
          route: Route;
          score: number;
          halfOpen: boolean;
          victim: { sessionKey: string; idleMs: number };
        }> = [];
        for (const route of candidates) {
          if (hasProxy && !route.url) continue;
          const usable = this.isUsable(route, opts, false, now);
          if (usable.ok || (usable.reason !== "sessions" && usable.reason !== "ip-sessions")) continue;
          const victim = this.affinity.findEvictableVictim(
            route,
            this.routes,
            opts.sessionKey,
            usable.reason === "ip-sessions",
            this.cfg,
            now,
          );
          if (!victim) continue;
          const score = this.scoreFor(route, opts, now, {
            isHalfOpen: false,
            needsEviction: true,
            oldestIdleMs: victim.idleMs,
          });
          evictable.push({ route, score, halfOpen: false, victim });
        }
        if (evictable.length > 0) {
          const pick = pickCandidate(evictable);
          this.clearSessionAffinity(pick.victim.sessionKey);
          this.log.info("evicted idle session affinity to free egress slot", {
            route: pick.route.id,
            evictedSession: pick.victim.sessionKey,
            idleMs: pick.victim.idleMs,
          });
          // Re-verify usability after eviction (guards against concurrent
          // same-IP discovery or lowered maxSessionsPerRoute after reload).
          const recheck = this.isUsable(pick.route, opts, false, Date.now());
          if (recheck.ok) {
            const reservation = this.reserve(pick.route, opts, !!recheck.halfOpen);
            if (reservation.waitMs > 0) {
              await sleepAbortable(reservation.waitMs, opts.signal).catch((err) => {
                reservation.lease.release({ ok: false, status: 499 });
                throw err;
              });
            }
            return reservation.lease;
          }
          continue;
        }
      }

      const sleepMs = classifyWait(blocks, deadline - Date.now());
      if (sleepMs == null) break;
      await sleepAbortable(sleepMs, opts.signal);
    }

    // Last resort: direct, but only when the proxy routes are hard-blocked
    // (quota / health), not merely busy with concurrency or RPM. Falling back
    // to the host IP under load would defeat the isolation guarantee.
    if (this.cfg.allowDirect && this.cfg.egressMode !== "proxy_only") {
      const proxyCandidates = candidates.filter((r) => !!r.url);
      const proxyHardBlocked =
        proxyCandidates.length === 0 ||
        proxyCandidates.every((r) => {
          const usable = this.isUsable(r, opts, false);
          return !usable.ok && ["quota", "unhealthy", "cooldown"].includes(usable.reason ?? "");
        });
      const direct = this.routes.find((r) => r.id === DIRECT_ROUTE_ID && !opts.exclude?.has(r.id));
      const directCountryOk =
        opts.ignoreCountry ||
        !this.cfg.lockCountry ||
        !opts.country ||
        direct?.country?.toUpperCase() === opts.country.toUpperCase();
      if (direct && proxyHardBlocked && directCountryOk) {
        const usable = this.isUsable(direct, opts, false);
        if (usable.ok) {
          const reservation = this.reserve(direct, opts, !!usable.halfOpen);
          if (reservation.waitMs > 0) {
            await sleepAbortable(reservation.waitMs, opts.signal).catch((err) => {
              reservation.lease.release({ ok: false, status: 499 });
              throw err;
            });
          }
          return reservation.lease;
        }
      }
    }

    const quotaBlocked =
      candidates.length > 0
        ? candidates.every((r) => this.isQuotaBlocked(r))
        : quotaPinned;
    if (quotaBlocked) {
      const quotaWait =
        candidates.length > 0
          ? candidates
              .map((r) => this.quotaBlockedUntil(r) || nextUtcMidnight())
              .reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY)
          : nextUtcMidnight();
      throw rateLimited(
        "No egress route has free-tier quota remaining for this UTC day",
        Math.max(1000, quotaWait - Date.now()),
        QUOTA_EXHAUSTED_CODE,
      );
    }
    const rateLimitWaits: number[] = [];
    for (const r of candidates) {
      const u = this.isUsable(r, opts, false);
      if (u.ok || !u.waitMs) continue;
      if (
        ["concurrency", "sessions", "ip-sessions", "rpm", "quota"].includes(u.reason ?? "") ||
        (u.reason === "cooldown" && r.cooldownReason === "rate_limit")
      ) {
        rateLimitWaits.push(u.waitMs);
      }
    }
    if (
      rateLimitWaits.length > 0 ||
      (candidates.length === 0 && (pinnedDropReason === "rpm" || pinnedDropReason === "concurrency" || pinnedDropReason === "rate_limit"))
    ) {
      const wait = rateLimitWaits.length > 0 ? Math.min(...rateLimitWaits) : pinnedDropWaitMs;
      throw rateLimited(
        "All egress routes are in cooldown, rate-limited, or out of quota",
        Math.max(250, wait),
      );
    }
    throw new GatewayError({
      status: 503,
      type: "api_error",
      message: "No healthy egress route is available",
      code: "no_egress_route",
    });
  }

  clearAffinitiesForEgress(route: Route): void {
    this.affinity.clearEgress(route, this.routes);
  }

  private recordQuota(route: Route, usage: TokenUsage | undefined, now: number): void {
    const key = route.egressKey ?? `route:${route.id}`;
    const day = utcDay(now);
    this.store.incrementQuota(key, day, usage?.inputTokens ?? 0, usage?.outputTokens ?? 0);
  }

  release(route: Route, result: LeaseResult, sessionKey?: string, halfOpen = false): void {
    route.active = Math.max(0, route.active - 1);
    if (sessionKey) this.affinity.releaseSession(sessionKey);
    if (halfOpen) route.halfOpenInFlight = false;

    const now = Date.now();
    const status = result.status;

    if (result.ok && status >= 200 && status < 300) {
      if (!result.error) {
        route.failures = 0;
        route.probeFailures = 0;
        route.lastError = null;
      } else {
        route.lastError = result.error;
      }
      route.lastSuccessAt = now;
      route.health = "healthy";
      route.cooldownUntil = 0;
      route.cooldownReason = null;
      if (result.latencyMs != null && result.latencyMs > 0) {
        route.ewmaLatencyMs = updateEwmaLatency(route.ewmaLatencyMs, result.latencyMs);
      }
      this.recordQuota(route, result.usage, now);
      return;
    }

    if (result.countQuota) {
      this.recordQuota(route, result.usage, now);
    }

    if (status === 499) {
      // The caller disconnected; this says nothing about the egress.
      return;
    }

    if (status === 429) {
      if (result.gateRejected) {
        route.lastError = result.error ?? "upstream runtime gate 429";
        return;
      }
      const duration =
        result.retryAfterMs && result.retryAfterMs > 0
          ? result.retryAfterMs
          : Math.max(1000, nextUtcMidnight(now) - now);
      const until = now + duration;
      const key = route.egressKey ?? `route:${route.id}`;
      if (result.quotaExhausted !== false) {
        route.quotaUntil = Math.max(route.quotaUntil, until);
        this.store.blockQuota(key, utcDay(now), until);
        if (!result.deferClearAffinities) {
          this.clearAffinitiesForEgress(route);
        }
        this.log.warn("free-tier quota exhausted on egress", {
          route: route.id,
          egress: route.egressIp,
          retryAfterMs: result.retryAfterMs,
        });
      } else {
        const cooldownMs = Math.max(15_000, result.retryAfterMs ?? 0);
        route.cooldownUntil = Math.max(route.cooldownUntil, now + cooldownMs);
        route.cooldownReason = "rate_limit";
      }
      return;
    }

    if (status >= 500 || status === 0) {
      route.failures++;
      route.lastError = result.error ?? `upstream status ${status}`;
      route.cooldownUntil = Math.max(route.cooldownUntil, now + this.cfg.quarantineMs);
      route.cooldownReason = "error";
      if (route.failures >= 2) route.health = "unhealthy";
      this.log.warn("egress failure", {
        route: route.id,
        status,
        failures: route.failures,
        error: route.lastError,
      });
    }
    // 401/403 are identity/gate problems, not egress health problems. Keep the
    // route in service so a single bad request does not drain the pool.
  }

  hadTrafficToday(route: Route): boolean {
    const row = this.store.getQuota(this.quotaKey(route), utcDay());
    return (row?.requests ?? 0) > 0 || route.lastSuccessAt > 0;
  }

  isLowUsageActive(route: Route): boolean {
    const reqs = this.store.getQuota(this.quotaKey(route), utcDay())?.requests ?? 0;
    return (reqs > 0 || route.lastSuccessAt > 0) && reqs < LOW_USAGE_ACTIVE_THRESHOLD;
  }

  revertQuotaBlockToCooldown(route: Route, cooldownMs = this.cfg.quarantineMs): void {
    const key = this.quotaKey(route);
    const day = utcDay();
    route.quotaUntil = 0;
    this.store.unblockQuota(key, day);
    route.cooldownUntil = Math.max(route.cooldownUntil, Date.now() + cooldownMs);
    route.cooldownReason = "rate_limit";
  }

  clearSessionAffinity(sessionKey: string): void {
    this.affinity.clearSession(sessionKey);
  }

  hasAlternative(
    sessionKey: string,
    exclude: Set<string>,
    country?: string | null,
    allowDirectFallback = false,
  ): boolean {
    const opts: AcquireOptions = { sessionKey, exclude, country };
    const now = Date.now();
    return hasUsableAlternative(this.routes, opts, this.cfg, {
      isUsable: (r) => this.isUsable(r, opts, false, now),
      hasEvictableVictim: (r, matchSameIp) =>
        !!this.affinity.findEvictableVictim(r, this.routes, sessionKey, matchSameIp, this.cfg, now),
      allowDirectFallback,
    });
  }

  stats(): Record<string, unknown> {
    const now = Date.now();
    const day = utcDay(now);
    return {
      mode: this.cfg.egressMode,
      ready: this.isReady,
      routes: this.routes.map((r) => {
        const row = this.store.getQuota(this.quotaKey(r), day);
        const blocked = row?.blockedUntil && row.blockedUntil > now;
        const cooldown = r.cooldownUntil > now;
        return {
          id: r.id,
          label: r.label,
          tier: r.tier,
          proxy: r.url ? maskedProxy(r.url) : "direct",
          egressIp: r.egressIp,
          egressKey: r.egressKey,
          country: r.country,
          healthy: r.health,
          latencyMs: r.latencyMs,
          ewmaLatencyMs: r.ewmaLatencyMs,
          active: r.active,
          rpm: pruneRpmWindow(r, now),
          failures: r.failures,
          probeFailures: r.probeFailures,
          sessions: this.affinity.sessionCountFor(r, undefined, now),
          requestsToday: row?.requests ?? 0,
          blockedUntil: blocked ? new Date(row!.blockedUntil).toISOString() : null,
          cooldownUntil: cooldown ? new Date(r.cooldownUntil).toISOString() : null,
          lastProbeAt: r.lastProbeAt || null,
          lastSuccessAt: r.lastSuccessAt || null,
          lastError: r.lastError,
        };
      }),
    };
  }
}

export function retryAfterFromHeader(header: string | null): number {
  return retryAfterToMs(header);
}
