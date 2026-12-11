import type { Config, ProxyConfig } from "../config.ts";
import { DIRECT_ROUTE_ID, maskedProxy } from "../config.ts";
import type { Store } from "../store.ts";
import type { Logger } from "../util/log.ts";
import { normalizeEgressIp, nextUtcMidnight, retryAfterToMs, sleep, utcDay } from "../util/text.ts";
import { GatewayError, rateLimited, upstreamError } from "../util/errors.ts";
import { probeEgress, type ProbeResult } from "./probe.ts";
import {
  classifyWait,
  pickCandidate,
  scoreRoute,
  updateEwmaLatency,
  type BlockInfo,
} from "./strategy.ts";
import type { TokenUsage } from "../upstream/types.ts";

export type RouteHealth = "unknown" | "healthy" | "unhealthy";

/** Distinguishes an exhausted IP bucket from RPM/concurrency backpressure. */
export const QUOTA_EXHAUSTED_CODE = "egress_quota_exhausted";

export interface Route {
  id: string;
  url: string | null;
  label: string;
  tier: number;
  configuredCountry: string | null;
  egressIp: string | null;
  egressKey: string | null;
  country: string | null;
  latencyMs: number | null;
  ewmaLatencyMs: number | null;
  health: RouteHealth;
  failures: number;
  probeFailures: number;
  halfOpenInFlight: boolean;
  lastSuccessAt: number;
  cooldownUntil: number;
  cooldownReason: "rate_limit" | "error" | null;
  quotaUntil: number;
  active: number;
  lastRequestAt: number;
  lastProbeAt: number;
  lastError: string | null;
  rpm: number[];
}

export interface LeaseResult {
  ok: boolean;
  status: number;
  retryAfterMs?: number;
  usage?: TokenUsage;
  latencyMs?: number;
  quotaExhausted?: boolean;
  /** Count the request against the IP bucket even though the attempt failed. */
  countQuota?: boolean;
  error?: string;
}

export interface AcquireOptions {
  sessionKey: string;
  requestedModel?: string;
  country?: string | null;
  allowQuotaFailover?: boolean;
  exclude?: Set<string>;
  /** Internal: the country pin was already lifted for this acquisition. */
  ignoreCountry?: boolean;
}

interface UsableCheck {
  ok: boolean;
  reason?: string;
  waitMs?: number;
  halfOpen?: boolean;
}

interface Assignment {
  routeId: string;
  expiresAt: number;
  lastUsedAt: number;
}

export class RouteLease {
  private released = false;
  readonly route: Route;
  private readonly pool: EgressPool;
  private readonly sessionKey: string;
  private readonly halfOpen: boolean;

  constructor(pool: EgressPool, route: Route, sessionKey: string, halfOpen = false) {
    this.pool = pool;
    this.route = route;
    this.sessionKey = sessionKey;
    this.halfOpen = halfOpen;
  }

  release(result: LeaseResult): void {
    if (this.released) return;
    this.released = true;
    this.pool.release(this.route, result, this.sessionKey, this.halfOpen);
  }
}

export class EgressPool {
  private routes: Route[] = [];
  private assignments = new Map<string, Assignment>();
  private activeSessions = new Map<string, number>();
  private probeTimer?: ReturnType<typeof setInterval>;
  private lastProbePass = 0;
  private probing = false;

  constructor(
    private readonly cfg: Config,
    private readonly store: Store,
    private readonly log: Logger,
  ) {
    this.loadRoutes();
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
      next.push({
        id,
        url,
        label,
        tier: Math.max(1, Math.floor(tier)),
        configuredCountry: country,
        egressIp: state?.egressIp ?? null,
        egressKey: state?.egressKey ?? null,
        country: state?.country?.toUpperCase() ?? country,
        latencyMs: state?.latencyMs ?? null,
        ewmaLatencyMs: state?.latencyMs ?? null,
        health:
          state?.healthy === 1
            ? "healthy"
            : state?.healthy === 0 && state?.checkedAt && this.cfg.probeIntervalMs > 0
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
        lastProbeAt: state?.checkedAt ?? 0,
        lastError: state?.lastError ?? null,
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
    const byId = new Map(next.map((r) => [r.id, r]));
    for (const a of this.store.listAffinities()) {
      const target = byId.get(a.routeId);
      if (!target || this.quotaRemaining(target) <= 0) {
        // Drop affinities pointing to removed or already-exhausted routes so
        // restart state starts clean and routes are not artificially pinned.
        this.store.clearAffinity(a.sessionKey);
        continue;
      }
      this.assignments.set(a.sessionKey, {
        routeId: a.routeId,
        expiresAt: a.expiresAt,
        lastUsedAt: a.lastUsedAt,
      });
    }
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
    this.cfg.proxies = proxies;
    this.cfg.egressMode = mode;
    this.cfg.allowDirect = allowDirect;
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
        egressIp: state?.egressIp ?? null,
        egressKey: state?.egressKey ?? null,
        country: state?.country?.toUpperCase() ?? country,
        latencyMs: state?.latencyMs ?? null,
        ewmaLatencyMs: state?.latencyMs ?? null,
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
    const ids = new Set(next.map((r) => r.id));
    for (const [key, assignment] of this.assignments) {
      if (!ids.has(assignment.routeId)) {
        this.assignments.delete(key);
        this.store.clearAffinity(key);
      }
    }
    this.log.info("egress routes reloaded", { routes: next.length });
    if (this.cfg.probeIntervalMs > 0) void this.probeAll();
  }

  start(): void {
    if (this.probeTimer) return;
    if (this.cfg.probeIntervalMs <= 0) {
      this.log.info("egress probing disabled by config");
      return;
    }
    void this.probeAll();
    this.probeTimer = setInterval(() => void this.probeAll(), this.cfg.probeIntervalMs);
    this.probeTimer.unref?.();
  }

  stop(): void {
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = undefined;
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
      (this.lastProbePass > 0 || activePool.some((r) => r.health === "healthy")) &&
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
    if (this.probing) return;
    this.probing = true;
    try {
      const queue = this.routes.filter((r) => r.url);
      // Direct is probed once as well; it is the baseline for the host IP.
      const direct = this.routes.find((r) => !r.url);
      if (direct) queue.unshift(direct);

      let cursor = 0;
      const workers = Array.from({ length: Math.max(1, this.cfg.probeConcurrency) }, async () => {
        while (cursor < queue.length) {
          const route = queue[cursor++]!;
          await this.probe(route);
        }
      });
      await Promise.allSettled(workers);
      this.lastProbePass = Date.now();
    } finally {
      this.probing = false;
    }
  }

  /**
   * Probe one egress. A single failed probe is not enough to take a route out
   * of service: probes share the tunnel with real traffic, so a timeout during
   * a burst can be a false negative. Two consecutive failures are required,
   * and a failure is discarded when a real request succeeded while the probe
   * was still in flight.
   */
  private async probe(route: Route): Promise<void> {
    const startedAt = Date.now();
    const proxy: ProxyConfig | null = route.url
      ? {
          id: route.id,
          url: route.url,
          label: route.label,
          country: route.configuredCountry ?? undefined,
          tier: route.tier,
        }
      : null;
    const result = await this.probeWithTimeout(proxy);
    route.lastProbeAt = Date.now();
    route.latencyMs = result.latencyMs;
    route.lastError = result.error;
    if (result.ok) {
      const recovered = route.health === "unhealthy";
      route.health = "healthy";
      route.failures = 0;
      route.probeFailures = 0;
      route.halfOpenInFlight = false;
      route.cooldownUntil = 0;
      route.cooldownReason = null;
      route.ewmaLatencyMs = updateEwmaLatency(route.ewmaLatencyMs, result.latencyMs);
      if (result.ip) {
        route.egressIp = result.ip;
        route.egressKey = result.egressKey ?? normalizeEgressIp(result.ip).key;
        const fallbackKey = `route:${route.id}`;
        if (route.egressKey !== fallbackKey) {
          // A 429 can arrive before the first probe and be recorded under the
          // route-level fallback key. Move that block to the real IP bucket so
          // the exhausted IP is not immediately used again.
          this.store.mergeQuota(fallbackKey, route.egressKey);
        }
      }
      route.country = (result.country ?? route.country)?.toUpperCase() ?? null;
      if (recovered) {
        this.log.info("egress recovered", {
          route: route.id,
          egress: route.egressIp,
          country: route.country,
          latencyMs: result.latencyMs,
        });
      }
    } else if (route.lastSuccessAt > startedAt) {
      // The probe was slow, but a live request completed after it began. The
      // tunnel is demonstrably working; do not punish the route for a stale
      // probe result.
      route.probeFailures = 0;
      route.lastError = null;
      this.log.debug("ignoring stale probe failure; traffic succeeded meanwhile", {
        route: route.id,
        probeLatencyMs: result.latencyMs,
        error: result.error,
      });
    } else {
      route.probeFailures++;
      if (route.probeFailures >= this.cfg.probeFailureThreshold) {
        const wasHealthy = route.health === "healthy";
        route.health = "unhealthy";
        route.cooldownUntil = Math.max(route.cooldownUntil, Date.now() + this.cfg.quarantineMs);
        route.cooldownReason = "error";
        if (wasHealthy) {
          this.log.warn("egress marked unhealthy after repeated probe failures", {
            route: route.id,
            egress: route.egressIp,
            failures: route.probeFailures,
            latencyMs: result.latencyMs,
            error: result.error,
          });
        }
      } else {
        this.log.warn("egress probe failed; keeping route in service", {
          route: route.id,
          egress: route.egressIp,
          failures: route.probeFailures,
          threshold: this.cfg.probeFailureThreshold,
          latencyMs: result.latencyMs,
          error: result.error,
        });
      }
    }
    this.store.saveRouteState({
      routeId: route.id,
      egressIp: route.egressIp,
      egressKey: route.egressKey,
      country: route.country,
      latencyMs: route.latencyMs,
      healthy: route.health === "healthy" ? 1 : 0,
      checkedAt: route.lastProbeAt,
      lastError: route.lastError,
    });
    this.log.debug("egress probe", {
      route: route.id,
      ok: result.ok,
      egress: route.egressIp,
      country: route.country,
      latencyMs: result.latencyMs,
      error: result.error,
    });
  }

  /**
   * Bun's proxy fetch does not always honour `AbortSignal.timeout` when a
   * tunnel stalls. Race the probe against a hard deadline so one stuck route
   * cannot leave `probeAll()` (and the next sweep) blocked indefinitely.
   */
  private async probeWithTimeout(proxy: ProxyConfig | null): Promise<ProbeResult> {
    const started = Date.now();
    const deadlineMs = Math.max(5_000, this.cfg.probeTimeoutMs * 3 + 2_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ProbeResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          ok: false,
          ip: null,
          egressKey: null,
          country: null,
          latencyMs: Date.now() - started,
          upstreamOk: false,
          error: "probe hard timeout",
        });
      }, deadlineMs);
    });
    try {
      return await Promise.race([probeEgress(proxy, this.cfg), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private quotaKey(route: Route): string {
    return route.egressKey ?? `route:${route.id}`;
  }

  private quotaRemaining(route: Route): number {
    const row = this.store.getQuota(this.quotaKey(route), utcDay());
    if (!row) return this.cfg.dailyRequestCap;
    if (row.blockedUntil > Date.now()) return 0;
    return Math.max(0, this.cfg.dailyRequestCap - row.requests);
  }

  private quotaBlockedUntil(route: Route): number {
    const row = this.store.getQuota(this.quotaKey(route), utcDay());
    return row?.blockedUntil && row.blockedUntil > Date.now() ? row.blockedUntil : 0;
  }

  private sessionCountFor(route: Route, excludeSession?: string): number {
    const now = Date.now();
    let count = 0;
    for (const [key, a] of this.assignments) {
      if (key === excludeSession) continue;
      if (a.routeId === route.id && a.expiresAt > now) count++;
    }
    return count;
  }

  private sessionsOnSameIp(route: Route, excludeSession?: string): number {
    if (!route.egressKey) return 0;
    let count = 0;
    const now = Date.now();
    const routeById = new Map(this.routes.map((r) => [r.id, r]));
    for (const [key, a] of this.assignments) {
      if (key === excludeSession) continue;
      if (a.expiresAt <= now) continue;
      const r = routeById.get(a.routeId);
      if (r?.egressKey === route.egressKey) count++;
    }
    return count;
  }

  private rpmCount(route: Route, now: number): number {
    while (route.rpm.length > 0 && route.rpm[0]! < now - 60_000) route.rpm.shift();
    return route.rpm.length;
  }

  private expireAssignments(): void {
    const now = Date.now();
    for (const [key, value] of this.assignments) {
      if (value.expiresAt <= now) this.assignments.delete(key);
    }
  }

  private candidatePool(opts: AcquireOptions): Route[] {
    let routes = this.routes.filter((r) => !opts.exclude?.has(r.id));
    if (this.cfg.egressMode === "direct") {
      routes = routes.filter((r) => !r.url);
    } else if (this.cfg.egressMode === "proxy_only") {
      routes = routes.filter((r) => !!r.url);
    } else if (!this.cfg.allowDirect) {
      routes = routes.filter((r) => !!r.url);
    }
    if (this.cfg.lockCountry && opts.country && !opts.ignoreCountry) {
      // Only routes whose probed country is known to match. A null country is
      // not treated as a wildcard: that would silently move a pinned session
      // to a different country when the matching routes are unavailable.
      const wanted = opts.country.toUpperCase();
      routes = routes.filter((r) => r.country?.toUpperCase() === wanted);
    }
    return routes;
  }

  private isUsable(route: Route, opts: AcquireOptions, isPinned = false): UsableCheck {
    const now = Date.now();
    let halfOpen = false;
    if (route.health === "unhealthy") {
      // Allow one half-open canary request after cooldown when the route was
      // quarantined by runtime failures rather than repeated probe failures.
      if (
        route.probeFailures < this.cfg.probeFailureThreshold &&
        route.cooldownUntil > 0 &&
        now >= route.cooldownUntil &&
        !route.halfOpenInFlight
      ) {
        halfOpen = true;
      } else {
        const waitMs =
          route.cooldownUntil > now
            ? route.cooldownUntil - now
            : Math.max(1000, this.cfg.probeIntervalMs || 5000);
        return { ok: false, reason: "unhealthy", waitMs };
      }
    }
    if (route.cooldownUntil > now) {
      return { ok: false, reason: "cooldown", waitMs: route.cooldownUntil - now };
    }
    if (this.quotaRemaining(route) <= 0) {
      const blockedUntil = this.quotaBlockedUntil(route);
      return {
        ok: false,
        reason: "quota",
        waitMs: blockedUntil > now ? blockedUntil - now : Math.max(1000, nextUtcMidnight(now) - now),
      };
    }
    if (route.active >= this.cfg.maxConcurrentPerRoute) {
      return { ok: false, reason: "concurrency", waitMs: 150 };
    }
    // Pinned sessions already own an affinity slot on their route; checking
    // maxSessionsPerRoute against them would fail when another session holds
    // a sibling slot or when limits change across reloads.
    if (!isPinned) {
      if (this.sessionCountFor(route, opts.sessionKey) >= this.cfg.maxSessionsPerRoute) {
        return { ok: false, reason: "sessions", waitMs: 500 };
      }
      if (this.sessionsOnSameIp(route, opts.sessionKey) >= this.cfg.maxSessionsPerRoute) {
        return { ok: false, reason: "ip-sessions", waitMs: 500 };
      }
    }
    const rpm = this.rpmCount(route, now);
    if (rpm >= this.cfg.routeRpm) {
      const oldest = route.rpm[0] ?? now;
      return { ok: false, reason: "rpm", waitMs: Math.max(100, oldest + 60_000 - now) };
    }
    return { ok: true, halfOpen };
  }

  private findEvictableVictim(
    route: Route,
    excludeSession: string,
    matchSameIp: boolean,
    now: number,
  ): { sessionKey: string; idleMs: number } | null {
    if (this.cfg.isolationMode !== "balanced" || this.cfg.sessionIdleEvictMs < 0) return null;

    const targetIds = new Set<string>([route.id]);
    if (matchSameIp && route.egressKey) {
      for (const r of this.routes) {
        if (r.egressKey === route.egressKey) targetIds.add(r.id);
      }
    }

    let victim: { sessionKey: string; idleMs: number } | null = null;
    for (const [key, assignment] of this.assignments) {
      if (key === excludeSession) continue;
      if (assignment.expiresAt <= now) continue;
      if (!targetIds.has(assignment.routeId)) continue;
      if ((this.activeSessions.get(key) ?? 0) > 0) continue;
      const idleMs = Math.max(0, now - assignment.lastUsedAt);
      if (idleMs < this.cfg.sessionIdleEvictMs) continue;
      if (!victim || idleMs > victim.idleMs) {
        victim = { sessionKey: key, idleMs };
      }
    }
    return victim;
  }

  private scoreFor(
    route: Route,
    opts: AcquireOptions,
    now: number,
    extra: { isHalfOpen: boolean; needsEviction: boolean; oldestIdleMs?: number },
  ): number {
    const requestsToday = this.store.getQuota(this.quotaKey(route), utcDay(now))?.requests ?? 0;
    const remainingToday = this.quotaRemaining(route);
    return scoreRoute(
      {
        tier: route.tier,
        sessions: this.sessionCountFor(route, opts.sessionKey),
        sameIpSessions: this.sessionsOnSameIp(route, opts.sessionKey),
        active: route.active,
        rpm: this.rpmCount(route, now),
        requestsToday,
        remainingToday,
        dailyRequestCap: this.cfg.dailyRequestCap,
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
        dailyRequestCap: this.cfg.dailyRequestCap,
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

    this.activeSessions.set(opts.sessionKey, (this.activeSessions.get(opts.sessionKey) ?? 0) + 1);

    const existing = this.assignments.get(opts.sessionKey);
    const expiresAt = now + this.cfg.sessionTtlMs;
    this.assignments.set(opts.sessionKey, { routeId: route.id, expiresAt, lastUsedAt: now });
    this.store.setAffinity(opts.sessionKey, route.id, this.cfg.sessionTtlMs);
    this.store.setSessionRoute(opts.sessionKey, route.id, route.country);
    if (existing && existing.routeId !== route.id) {
      this.log.info("session moved to a new egress", {
        session: opts.sessionKey,
        from: existing.routeId,
        to: route.id,
      });
    }
    return { lease: new RouteLease(this, route, opts.sessionKey, halfOpen), waitMs };
  }

  async acquire(opts: AcquireOptions): Promise<RouteLease> {
    try {
      return await this.acquireFrom(opts);
    } catch (err) {
      // Never return 429 or 503 for a pinned country while another healthy,
      // uncooled route exists in another country.
      if (
        err instanceof GatewayError &&
        (err.status === 503 || err.status === 429) &&
        this.cfg.lockCountry &&
        opts.country &&
        !opts.ignoreCountry
      ) {
        const now = Date.now();
        const relaxed = this.candidatePool({ ...opts, country: null });
        const hasCandidate = relaxed.some((route) => {
          const u = this.isUsable(route, opts, false);
          if (u.ok) return true;
          if (u.reason === "sessions" || u.reason === "ip-sessions") {
            return !!this.findEvictableVictim(route, opts.sessionKey, u.reason === "ip-sessions", now);
          }
          return false;
        });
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
    this.expireAssignments();
    const storedAffinity = this.assignments.get(opts.sessionKey) ?? this.store.getAffinity(opts.sessionKey);
    let candidates = this.candidatePool(opts);
    let quotaPinned = false;
    let pinnedDropReason: string | null = null;
    let pinnedDropWaitMs = 1000;

    if (storedAffinity) {
      const route = candidates.find((r) => r.id === storedAffinity.routeId);
      if (route) {
        const pinnedDeadline = Date.now() + this.cfg.acquireWaitMs;
        let concurrencyWaited = 0;
        const maxStickWait = Math.min(300, this.cfg.acquireWaitMs);
        while (true) {
          const usable = this.isUsable(route, opts, true);
          if (usable.ok) {
            const reservation = this.reserve(route, opts, !!usable.halfOpen);
            if (reservation.waitMs > 0) await sleep(reservation.waitMs);
            return reservation.lease;
          }
          const altExclude = new Set([...(opts.exclude ?? []), route.id]);
          if (usable.reason === "quota") {
            if (!this.cfg.quotaFailover) {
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
            candidates = this.candidatePool(opts);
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
            candidates = this.candidatePool(opts);
            break;
          }
          if (usable.reason === "rpm" && this.hasAlternative(opts.sessionKey, altExclude)) {
            this.log.info("pinned egress hit RPM limit; moving session to another egress", {
              session: opts.sessionKey,
              route: route.id,
            });
            this.clearSessionAffinity(opts.sessionKey);
            pinnedDropReason = "rpm";
            pinnedDropWaitMs = usable.waitMs ?? 1000;
            opts = { ...opts, exclude: altExclude };
            candidates = this.candidatePool(opts);
            break;
          }
          if (
            usable.reason === "concurrency" &&
            concurrencyWaited >= maxStickWait &&
            this.hasAlternative(opts.sessionKey, altExclude)
          ) {
            this.log.info("pinned egress is busy; moving session to another egress", {
              session: opts.sessionKey,
              route: route.id,
            });
            this.clearSessionAffinity(opts.sessionKey);
            pinnedDropReason = "concurrency";
            pinnedDropWaitMs = usable.waitMs ?? 250;
            opts = { ...opts, exclude: altExclude };
            candidates = this.candidatePool(opts);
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
          await sleep(sleepMs);
          if (usable.reason === "concurrency") concurrencyWaited += sleepMs;
        }
      } else {
        const configured = this.routes.find((r) => r.id === storedAffinity.routeId);
        if (configured) {
          // The affinity points at an excluded route (retry) or a different
          // country after failover. Clear it and let selection choose cleanly.
          this.clearSessionAffinity(opts.sessionKey);
        } else if (!opts.allowQuotaFailover) {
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
      const now = Date.now();
      const scored: Array<{ route: Route; score: number; halfOpen: boolean }> = [];
      const blocks: BlockInfo[] = [];

      for (const route of candidates) {
        // In auto mode direct is a fallback, not a peer of the proxies. Using
        // the host IP while a proxy is available leaks the operator's IP and
        // spends its quota unnecessarily.
        if (hasProxy && !route.url) continue;
        const usable = this.isUsable(route, opts, false);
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
        if (reservation.waitMs > 0) await sleep(reservation.waitMs);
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
          const usable = this.isUsable(route, opts, false);
          if (usable.ok || (usable.reason !== "sessions" && usable.reason !== "ip-sessions")) continue;
          const victim = this.findEvictableVictim(
            route,
            opts.sessionKey,
            usable.reason === "ip-sessions",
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
          const reservation = this.reserve(pick.route, opts, pick.halfOpen);
          if (reservation.waitMs > 0) await sleep(reservation.waitMs);
          return reservation.lease;
        }
      }

      const sleepMs = classifyWait(blocks, deadline - Date.now());
      if (sleepMs == null) break;
      await sleep(sleepMs);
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
          if (reservation.waitMs > 0) await sleep(reservation.waitMs);
          return reservation.lease;
        }
      }
    }

    const quotaBlocked =
      candidates.length > 0
        ? candidates.every((r) => this.quotaRemaining(r) <= 0 || this.quotaBlockedUntil(r) > 0)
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

  private clearAffinitiesForEgress(route: Route): void {
    const ids = new Set<string>([route.id]);
    if (route.egressKey) {
      for (const r of this.routes) {
        if (r.egressKey === route.egressKey) ids.add(r.id);
      }
    }
    for (const [key, assignment] of this.assignments) {
      if (ids.has(assignment.routeId)) {
        this.assignments.delete(key);
      }
    }
    for (const id of ids) {
      this.store.clearAffinitiesForRoute(id);
    }
  }

  private recordQuota(route: Route, usage: TokenUsage | undefined, now: number): void {
    const key = route.egressKey ?? `route:${route.id}`;
    const day = utcDay(now);
    this.store.incrementQuota(key, day, usage?.inputTokens ?? 0, usage?.outputTokens ?? 0);
    const row = this.store.getQuota(key, day);
    if (row && row.requests >= this.cfg.dailyRequestCap) {
      const until = nextUtcMidnight(now);
      route.quotaUntil = Math.max(route.quotaUntil, until);
      this.store.blockQuota(key, day, until);
      this.clearAffinitiesForEgress(route);
      this.log.warn("daily request cap reached; egress parked until UTC reset", {
        route: route.id,
        egress: route.egressIp,
        requests: row.requests,
        cap: this.cfg.dailyRequestCap,
      });
    }
  }

  release(route: Route, result: LeaseResult, sessionKey?: string, halfOpen = false): void {
    route.active = Math.max(0, route.active - 1);
    if (sessionKey) {
      const nextCount = (this.activeSessions.get(sessionKey) ?? 0) - 1;
      if (nextCount > 0) this.activeSessions.set(sessionKey, nextCount);
      else this.activeSessions.delete(sessionKey);
    }
    if (halfOpen) route.halfOpenInFlight = false;

    const now = Date.now();
    const status = result.status;

    if (result.ok && status >= 200 && status < 300) {
      route.failures = 0;
      route.probeFailures = 0;
      route.lastSuccessAt = now;
      route.health = "healthy";
      route.lastError = null;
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
      const duration =
        result.retryAfterMs && result.retryAfterMs > 0
          ? result.retryAfterMs
          : Math.max(1000, nextUtcMidnight(now) - now);
      const until = now + duration;
      const key = route.egressKey ?? `route:${route.id}`;
      if (result.quotaExhausted !== false) {
        route.quotaUntil = Math.max(route.quotaUntil, until);
        this.store.blockQuota(key, utcDay(now), until);
        this.clearAffinitiesForEgress(route);
        this.log.warn("free-tier quota exhausted on egress", {
          route: route.id,
          egress: route.egressIp,
          retryAfterMs: result.retryAfterMs,
        });
      } else {
        route.cooldownUntil = Math.max(route.cooldownUntil, now + 15_000);
        route.cooldownReason = "rate_limit";
      }
      return;
    }

    if (status >= 500 || status === 0 || result.error) {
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
    return (reqs > 0 || route.lastSuccessAt > 0) && reqs < Math.floor(this.cfg.dailyRequestCap * 0.6);
  }

  revertQuotaBlockToCooldown(route: Route, cooldownMs = this.cfg.quarantineMs): void {
    const key = this.quotaKey(route);
    const day = utcDay();
    const row = this.store.getQuota(key, day);
    if ((row?.requests ?? 0) >= this.cfg.dailyRequestCap) return;
    route.quotaUntil = 0;
    this.store.unblockQuota(key, day);
    route.cooldownUntil = Math.max(route.cooldownUntil, Date.now() + cooldownMs);
    route.cooldownReason = "rate_limit";
  }

  async waitForReady(maxMs = 20_000): Promise<boolean> {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      if (this.isReady) return true;
      await sleep(250);
    }
    return this.isReady;
  }

  clearSessionAffinity(sessionKey: string): void {
    this.assignments.delete(sessionKey);
    this.store.clearAffinity(sessionKey);
  }

  hasAlternative(sessionKey: string, exclude: Set<string>, country?: string | null): boolean {
    const opts: AcquireOptions = { sessionKey, exclude, country };
    const now = Date.now();
    return this.candidatePool(opts).some((r) => {
      const u = this.isUsable(r, opts, false);
      if (u.ok) return true;
      if (u.reason === "sessions" || u.reason === "ip-sessions") {
        return !!this.findEvictableVictim(r, sessionKey, u.reason === "ip-sessions", now);
      }
      return false;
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
          rpm: this.rpmCount(r, now),
          failures: r.failures,
          probeFailures: r.probeFailures,
          sessions: this.sessionCountFor(r),
          requestsToday: row?.requests ?? 0,
          remainingToday: blocked ? 0 : this.quotaRemaining(r),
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
