import type { Config, ProxyConfig } from "../config.ts";
import { DIRECT_ROUTE_ID, maskedProxy } from "../config.ts";
import type { Store } from "../store.ts";
import type { Logger } from "../util/log.ts";
import { normalizeEgressIp, nextUtcMidnight, retryAfterToMs, sleep, utcDay } from "../util/text.ts";
import { GatewayError, rateLimited, upstreamError } from "../util/errors.ts";
import { probeEgress, type ProbeResult } from "./probe.ts";
import type { TokenUsage } from "../upstream/types.ts";

export type RouteHealth = "unknown" | "healthy" | "unhealthy";

/** Distinguishes an exhausted IP bucket from RPM/concurrency backpressure. */
export const QUOTA_EXHAUSTED_CODE = "egress_quota_exhausted";

export interface Route {
  id: string;
  url: string | null;
  label: string;
  configuredCountry: string | null;
  egressIp: string | null;
  egressKey: string | null;
  country: string | null;
  latencyMs: number | null;
  health: RouteHealth;
  failures: number;
  probeFailures: number;
  lastSuccessAt: number;
  cooldownUntil: number;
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

function proxyOption(route: Route): any {
  if (!route.url) return false;
  return { url: route.url, respectNoProxy: false };
}

export class RouteLease {
  private released = false;
  readonly route: Route;
  private readonly pool: EgressPool;

  constructor(pool: EgressPool, route: Route) {
    this.pool = pool;
    this.route = route;
  }

  release(result: LeaseResult): void {
    if (this.released) return;
    this.released = true;
    this.pool.release(this.route, result);
  }
}

export class EgressPool {
  private routes: Route[] = [];
  private assignments = new Map<string, { routeId: string; expiresAt: number }>();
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
    const push = (id: string, url: string | null, label: string, country: string | null) => {
      const state = saved.get(id);
      next.push({
        id,
        url,
        label,
        configuredCountry: country,
        egressIp: state?.egressIp ?? null,
        egressKey: state?.egressKey ?? null,
        country: state?.country?.toUpperCase() ?? country,
        latencyMs: state?.latencyMs ?? null,
        health:
          state?.healthy === 1
            ? "healthy"
            : state?.healthy === 0 && state?.checkedAt && this.cfg.probeIntervalMs > 0
              ? "unhealthy"
              : "unknown",
        failures: 0,
        probeFailures: 0,
        lastSuccessAt: 0,
        cooldownUntil: 0,
        quotaUntil: 0,
        active: 0,
        lastRequestAt: 0,
        lastProbeAt: state?.checkedAt ?? 0,
        lastError: state?.lastError ?? null,
        rpm: [],
      });
    };

    if (this.cfg.egressMode !== "proxy_only") {
      push(DIRECT_ROUTE_ID, null, "direct", null);
    }
    for (const p of this.cfg.proxies) {
      push(p.id, p.url, p.label, p.country ?? null);
    }

    this.routes = next;
    const ids = new Set(next.map((r) => r.id));
    for (const a of this.store.listAffinities()) {
      if (!ids.has(a.routeId)) {
        // The proxy was removed from the config while sessions were pinned to
        // it. Drop the stale affinity instead of failing those sessions with a
        // 503 until its TTL expires.
        this.store.clearAffinity(a.sessionKey);
        continue;
      }
      this.assignments.set(a.sessionKey, { routeId: a.routeId, expiresAt: a.expiresAt });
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
    const push = (id: string, url: string | null, label: string, country: string | null) => {
      const old = previous.get(url ?? "direct");
      const state = saved.get(id);
      if (old) {
        old.id = id;
        old.label = label;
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
        configuredCountry: country,
        egressIp: state?.egressIp ?? null,
        egressKey: state?.egressKey ?? null,
        country: state?.country?.toUpperCase() ?? country,
        latencyMs: state?.latencyMs ?? null,
        health: "unknown",
        failures: 0,
        probeFailures: 0,
        lastSuccessAt: 0,
        cooldownUntil: 0,
        quotaUntil: 0,
        active: 0,
        lastRequestAt: 0,
        lastProbeAt: 0,
        lastError: null,
        rpm: [],
      });
    };
    if (mode !== "proxy_only") push(DIRECT_ROUTE_ID, null, "direct", null);
    for (const p of proxies) push(p.id, p.url, p.label, p.country ?? null);
    this.routes = next;
    const ids = new Set(next.map((r) => r.id));
    for (const [key, assignment] of this.assignments) {
      if (!ids.has(assignment.routeId)) {
        this.assignments.delete(key);
        this.store.clearAffinity(key);
      }
    }
    this.log.info("egress routes reloaded", { routes: next.length });
    void this.probeAll();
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
      ? { id: route.id, url: route.url, label: route.label, country: route.configuredCountry ?? undefined }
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
      route.cooldownUntil = 0;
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

  private isUsable(route: Route, opts: AcquireOptions): { ok: boolean; reason?: string; waitMs?: number } {
    const now = Date.now();
    if (route.health === "unhealthy") {
      const waitMs =
        route.cooldownUntil > now
          ? route.cooldownUntil - now
          : Math.max(1000, this.cfg.probeIntervalMs || 5000);
      return { ok: false, reason: "unhealthy", waitMs };
    }
    if (route.cooldownUntil > now) return { ok: false, reason: "cooldown", waitMs: route.cooldownUntil - now };
    if (this.quotaRemaining(route) <= 0) {
      const blockedUntil = this.quotaBlockedUntil(route);
      return {
        ok: false,
        reason: "quota",
        waitMs: blockedUntil > now ? blockedUntil - now : Math.max(1000, nextUtcMidnight(now) - now),
      };
    }
    if (route.active >= this.cfg.maxConcurrentPerRoute) return { ok: false, reason: "concurrency", waitMs: 250 };
    if (this.sessionCountFor(route, opts.sessionKey) >= this.cfg.maxSessionsPerRoute) {
      return { ok: false, reason: "sessions", waitMs: 500 };
    }
    if (this.sessionsOnSameIp(route, opts.sessionKey) >= this.cfg.maxSessionsPerRoute) {
      return { ok: false, reason: "ip-sessions", waitMs: 500 };
    }
    const rpm = this.rpmCount(route, now);
    if (rpm >= this.cfg.routeRpm) {
      const oldest = route.rpm[0] ?? now;
      return { ok: false, reason: "rpm", waitMs: Math.max(100, oldest + 60_000 - now) };
    }
    return { ok: true };
  }

  /**
   * Reserve the route synchronously: active count, RPM slot, session affinity
   * and the minimum-gap timestamp all move before the caller can yield. The
   * caller sleeps afterwards, so a concurrent acquire cannot pass the same
   * limit checks and over-subscribe the egress.
   */
  private reserve(route: Route, opts: AcquireOptions): { lease: RouteLease; waitMs: number } {
    const now = Date.now();
    const at =
      this.cfg.minRequestGapMs > 0
        ? Math.max(now, route.lastRequestAt + this.cfg.minRequestGapMs)
        : now;
    const waitMs = Math.max(0, at - now);
    route.lastRequestAt = at;
    route.active++;
    route.rpm.push(now);
    route.health = route.health === "unknown" ? "healthy" : route.health;

    const existing = this.assignments.get(opts.sessionKey);
    const expiresAt = now + this.cfg.sessionTtlMs;
    this.assignments.set(opts.sessionKey, { routeId: route.id, expiresAt });
    this.store.setAffinity(opts.sessionKey, route.id, this.cfg.sessionTtlMs);
    this.store.setSessionRoute(opts.sessionKey, route.id, route.country);
    if (existing && existing.routeId !== route.id) {
      this.log.info("session moved to a new egress", {
        session: opts.sessionKey,
        from: existing.routeId,
        to: route.id,
      });
    }
    return { lease: new RouteLease(this, route), waitMs };
  }

  async acquire(opts: AcquireOptions): Promise<RouteLease> {
    try {
      return await this.acquireFrom(opts);
    } catch (err) {
      // This pool usually has one route per country. If the country pinned to
      // a session has no usable egress, refusing every request is worse than
      // moving that session to another healthy egress. Health failures and an
      // exhausted daily IP bucket are recoverable by moving; RPM/concurrency
      // stay deliberate backpressure and never cross the country boundary.
      if (
        err instanceof GatewayError &&
        (err.status === 503 || err.code === QUOTA_EXHAUSTED_CODE) &&
        this.cfg.lockCountry &&
        opts.country &&
        !opts.ignoreCountry
      ) {
        const relaxed = this.candidatePool({ ...opts, country: null });
        if (relaxed.some((route) => this.isUsable(route, opts).ok)) {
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
    const affinity = this.store.getAffinity(opts.sessionKey);
    let candidates = this.candidatePool(opts);
    let quotaPinned = false;

    if (affinity) {
      const route = candidates.find((r) => r.id === affinity.routeId);
      if (route) {
        const usable = this.isUsable(route, opts);
        if (usable.ok) {
          const reservation = this.reserve(route, opts);
          if (reservation.waitMs > 0) await sleep(reservation.waitMs);
          return reservation.lease;
        }
        if (usable.reason === "quota") {
          // An IP that reached its free-tier daily cap cannot serve this
          // conversation again before the UTC reset. Keeping the affinity
          // turns every later turn into a 429 and kills a long agent session;
          // move it now. The response context lives in the local store, so
          // previous_response_id still resolves after the egress IP changes.
          this.log.warn("pinned egress hit its daily quota; moving this session", {
            session: opts.sessionKey,
            route: route.id,
            egress: route.egressIp,
            retryAfterMs: usable.waitMs,
          });
          this.clearSessionAffinity(opts.sessionKey);
          quotaPinned = true;
          opts = { ...opts, exclude: new Set([...(opts.exclude ?? []), route.id]) };
          candidates = this.candidatePool(opts);
        } else if (usable.reason === "unhealthy" || usable.reason === "cooldown") {
          // A dead tunnel is not a reason to keep a conversation pinned to it.
          // Drop the affinity and let the normal selection find a live route
          // (same country first, then the cross-country fallback above).
          this.log.warn("pinned egress is unhealthy; moving this session", {
            session: opts.sessionKey,
            route: route.id,
            reason: usable.reason,
            error: route.lastError,
          });
          this.clearSessionAffinity(opts.sessionKey);
        } else if (!opts.allowQuotaFailover) {
          throw rateLimited(
            "The egress route for this session is at its concurrency, RPM or session limit",
            usable.waitMs ?? this.cfg.quarantineMs,
          );
        }
      } else {
        const configured = this.routes.find((r) => r.id === affinity.routeId);
        if (configured) {
          // The affinity points at a route outside the requested country
          // (normally after a failover that has not updated the session row
          // yet). Re-select instead of failing the request.
          this.clearSessionAffinity(opts.sessionKey);
        } else if (!opts.allowQuotaFailover) {
          throw upstreamError("The egress route pinned to this session is no longer configured", 503);
        }
      }
    }

    // There is no point spinning for 2.5 s when every candidate is unhealthy:
    // only a probe or a cooldown expiry can change that, and neither happens
    // within the acquisition window. The caller's country fallback can then
    // run immediately.
    if (
      candidates.length > 0 &&
      candidates.every((route) => {
        const usable = this.isUsable(route, opts);
        return !usable.ok && (usable.reason === "unhealthy" || usable.reason === "cooldown");
      })
    ) {
      throw new GatewayError({
        status: 503,
        type: "api_error",
        message: "All egress routes in the selected country are unhealthy",
        code: "no_egress_route",
      });
    }

    const deadline = Date.now() + 2500;
    const hasProxy = candidates.some((r) => !!r.url);
    while (Date.now() < deadline) {
      const scored: Array<{ route: Route; score: number }> = [];
      for (const route of candidates) {
        // In auto mode direct is a fallback, not a peer of the proxies. Using
        // the host IP while a proxy is available leaks the operator's IP and
        // spends its quota unnecessarily.
        if (hasProxy && !route.url) continue;
        const usable = this.isUsable(route, opts);
        if (!usable.ok) continue;
        const sessions = this.sessionCountFor(route, opts.sessionKey);
        const sameIp = this.sessionsOnSameIp(route, opts.sessionKey);
        const requests = this.store.getQuota(this.quotaKey(route), utcDay())?.requests ?? 0;
        const score =
          sessions * 20 +
          sameIp * 12 +
          route.active * 25 +
          requests * 0.25 +
          (route.latencyMs ?? 800) / 100 +
          (route.health === "unknown" ? 5 : 0) +
          Math.random() * 3;
        scored.push({ route, score });
      }

      if (scored.length > 0) {
        scored.sort((a, b) => a.score - b.score);
        const pick = scored[Math.floor(Math.random() * Math.min(3, scored.length))]!;
        const reservation = this.reserve(pick.route, opts);
        if (reservation.waitMs > 0) await sleep(reservation.waitMs);
        return reservation.lease;
      }

      // Wait for a slot if the only blocker is concurrency / RPM.
      let minWait = Infinity;
      for (const route of candidates) {
        const usable = this.isUsable(route, opts);
        if (!usable.ok && usable.waitMs) minWait = Math.min(minWait, usable.waitMs);
      }
      if (!Number.isFinite(minWait)) break;
      await sleep(Math.min(minWait, 300));
    }

    // Last resort: direct, but only when the proxy routes are hard-blocked
    // (quota / health), not merely busy with concurrency or RPM. Falling back
    // to the host IP under load would defeat the isolation guarantee.
    if (this.cfg.allowDirect && this.cfg.egressMode !== "proxy_only") {
      const proxyCandidates = candidates.filter((r) => !!r.url);
      const proxyHardBlocked =
        proxyCandidates.length === 0 ||
        proxyCandidates.every((r) => {
          const usable = this.isUsable(r, opts);
          return !usable.ok && ["quota", "unhealthy", "cooldown"].includes(usable.reason ?? "");
        });
      const direct = this.routes.find((r) => r.id === DIRECT_ROUTE_ID && !opts.exclude?.has(r.id));
      const directCountryOk =
        opts.ignoreCountry ||
        !this.cfg.lockCountry ||
        !opts.country ||
        direct?.country?.toUpperCase() === opts.country.toUpperCase();
      if (direct && proxyHardBlocked && directCountryOk) {
        const usable = this.isUsable(direct, opts);
        if (usable.ok) {
          const reservation = this.reserve(direct, opts);
          if (reservation.waitMs > 0) await sleep(reservation.waitMs);
          return reservation.lease;
        }
      }
    }

    const quotaBlocked =
      quotaPinned ||
      (candidates.length > 0 &&
        candidates.every((r) => this.quotaRemaining(r) <= 0 || this.quotaBlockedUntil(r) > 0));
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
    const waits = candidates
      .map((r) => this.isUsable(r, opts))
      .filter((u) => !u.ok && u.waitMs && ["concurrency", "sessions", "ip-sessions", "rpm"].includes(u.reason ?? ""))
      .map((u) => u.waitMs!);
    if (waits.length > 0) {
      throw rateLimited(
        "All egress routes are at their concurrency, RPM or session isolation limit",
        Math.max(250, Math.min(...waits)),
      );
    }
    throw new GatewayError({
      status: 503,
      type: "api_error",
      message: "No healthy egress route is available",
      code: "no_egress_route",
    });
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
      this.log.warn("daily request cap reached; egress parked until UTC reset", {
        route: route.id,
        egress: route.egressIp,
        requests: row.requests,
        cap: this.cfg.dailyRequestCap,
      });
    }
  }

  release(route: Route, result: LeaseResult): void {
    route.active = Math.max(0, route.active - 1);
    const now = Date.now();
    const status = result.status;

    if (result.ok && status >= 200 && status < 300) {
      route.failures = 0;
      route.probeFailures = 0;
      route.lastSuccessAt = now;
      route.health = "healthy";
      route.lastError = null;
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
        this.log.warn("free-tier quota exhausted on egress", {
          route: route.id,
          egress: route.egressIp,
          retryAfterMs: result.retryAfterMs,
        });
      } else {
        route.cooldownUntil = Math.max(route.cooldownUntil, now + 15_000);
      }
      return;
    }

    if (status >= 500 || status === 0 || result.error) {
      route.failures++;
      route.lastError = result.error ?? `upstream status ${status}`;
      route.cooldownUntil = Math.max(route.cooldownUntil, now + this.cfg.quarantineMs);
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

  hasAlternative(sessionKey: string, exclude: Set<string>): boolean {
    const opts: AcquireOptions = { sessionKey, exclude };
    return this.candidatePool(opts).some((r) => this.isUsable(r, opts).ok);
  }

  stats(): Record<string, unknown> {
    const day = utcDay();
    return {
      mode: this.cfg.egressMode,
      ready: this.isReady,
      routes: this.routes.map((r) => {
        const row = this.store.getQuota(this.quotaKey(r), day);
        const blocked = row?.blockedUntil && row.blockedUntil > Date.now();
        return {
          id: r.id,
          label: r.label,
          proxy: r.url ? maskedProxy(r.url) : "direct",
          egressIp: r.egressIp,
          egressKey: r.egressKey,
          country: r.country,
          healthy: r.health,
          latencyMs: r.latencyMs,
          active: r.active,
          failures: r.failures,
          probeFailures: r.probeFailures,
          sessions: this.sessionCountFor(r),
          requestsToday: row?.requests ?? 0,
          remainingToday: blocked ? 0 : this.quotaRemaining(r),
          blockedUntil: blocked ? new Date(row!.blockedUntil).toISOString() : null,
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
