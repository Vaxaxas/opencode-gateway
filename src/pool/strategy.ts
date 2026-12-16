import type { Config } from "../config.ts";
import type { AcquireOptions, Route, UsableCheck } from "./types.ts";

export interface RouteMetrics {
  tier: number;
  sessions: number;
  sameIpSessions: number;
  active: number;
  rpm: number;
  requestsToday: number;
  ewmaLatencyMs: number | null;
  health: "unknown" | "healthy" | "unhealthy";
  failures: number;
  probeFailures: number;
  isHalfOpen: boolean;
  needsEviction: boolean;
  oldestIdleMs?: number;
}

export interface ScoringConfig {
  routeRpm: number;
}

export interface BlockInfo {
  reason: string;
  waitMs?: number;
}

export interface UsabilityContext {
  cfg: Pick<
    Config,
    "probeFailureThreshold" | "probeIntervalMs" | "maxConcurrentPerRoute" | "maxSessionsPerRoute" | "routeRpm"
  >;
  now: number;
  isPinned: boolean;
  quotaBlockedUntil: number;
  sessionCount: number;
  sameIpSessionCount: number;
}

export function pruneRpmWindow(route: Route, now: number): number {
  while (route.rpm.length > 0 && route.rpm[0]! < now - 60_000) route.rpm.shift();
  return route.rpm.length;
}

export function candidatePool(
  routes: Route[],
  opts: AcquireOptions,
  cfg: Pick<Config, "egressMode" | "allowDirect" | "lockCountry">,
): Route[] {
  let out = routes.filter((r) => !opts.exclude?.has(r.id));
  if (cfg.egressMode === "direct") {
    out = out.filter((r) => !r.url);
  } else if (cfg.egressMode === "proxy_only") {
    out = out.filter((r) => !!r.url);
  } else if (!cfg.allowDirect) {
    out = out.filter((r) => !!r.url);
  }
  if (cfg.lockCountry && opts.country && !opts.ignoreCountry) {
    // Only routes whose probed country is known to match. A null country is
    // not treated as a wildcard: that would silently move a pinned session
    // to a different country when the matching routes are unavailable.
    const wanted = opts.country.toUpperCase();
    out = out.filter((r) => r.country?.toUpperCase() === wanted);
  }
  return out;
}

export function isRouteUsable(route: Route, ctx: UsabilityContext): UsableCheck {
  const { cfg, now, isPinned, quotaBlockedUntil, sessionCount, sameIpSessionCount } = ctx;
  let halfOpen = false;
  if (route.health === "unhealthy") {
    // Allow one half-open canary request after cooldown when the route was
    // quarantined by runtime failures rather than repeated probe failures.
    if (
      route.probeFailures < cfg.probeFailureThreshold &&
      route.cooldownUntil > 0 &&
      now >= route.cooldownUntil &&
      !route.halfOpenInFlight
    ) {
      halfOpen = true;
    } else {
      const waitMs =
        route.cooldownUntil > now
          ? route.cooldownUntil - now
          : Math.max(1000, cfg.probeIntervalMs || 5000);
      return { ok: false, reason: "unhealthy", waitMs };
    }
  }
  if (route.cooldownUntil > now) {
    return { ok: false, reason: "cooldown", waitMs: route.cooldownUntil - now };
  }
  if (quotaBlockedUntil > now) {
    return {
      ok: false,
      reason: "quota",
      waitMs: quotaBlockedUntil - now,
    };
  }
  // A value <= 0 disables local concurrency throttling (single-user unlimited mode).
  if (cfg.maxConcurrentPerRoute > 0 && route.active >= cfg.maxConcurrentPerRoute) {
    return { ok: false, reason: "concurrency", waitMs: 150 };
  }
  // Always prune the 60s RPM window for telemetry; only enforce when routeRpm > 0.
  const rpm = pruneRpmWindow(route, now);
  if (cfg.routeRpm > 0 && rpm >= cfg.routeRpm) {
    const oldest = route.rpm[0] ?? now;
    return { ok: false, reason: "rpm", waitMs: Math.max(100, oldest + 60_000 - now) };
  }
  // Pinned sessions already own an affinity slot on their route; checking
  // maxSessionsPerRoute against them would fail when another session holds
  // a sibling slot or when limits change across reloads. <= 0 disables slot caps.
  if (!isPinned && cfg.maxSessionsPerRoute > 0) {
    if (sessionCount >= cfg.maxSessionsPerRoute) {
      return { ok: false, reason: "sessions", waitMs: 500 };
    }
    if (sameIpSessionCount >= cfg.maxSessionsPerRoute) {
      return { ok: false, reason: "ip-sessions", waitMs: 500 };
    }
  }
  return { ok: true, halfOpen };
}

export function hasUsableAlternative(
  routes: Route[],
  opts: AcquireOptions,
  cfg: Pick<Config, "egressMode" | "allowDirect" | "lockCountry">,
  helpers: {
    isUsable: (route: Route) => UsableCheck;
    hasEvictableVictim: (route: Route, matchSameIp: boolean) => boolean;
    allowDirectFallback?: boolean;
  },
): boolean {
  const candidates = candidatePool(routes, opts, cfg);
  const proxyCandidates = candidates.filter((r) => !!r.url);
  let skipDirect = cfg.egressMode === "auto" && routes.some((r) => !!r.url);

  if (skipDirect && helpers.allowDirectFallback && cfg.allowDirect) {
    const proxiesHardBlocked =
      proxyCandidates.length === 0 ||
      proxyCandidates.every((r) => {
        const u = helpers.isUsable(r);
        return !u.ok && ["quota", "unhealthy", "cooldown"].includes(u.reason ?? "");
      });
    if (proxiesHardBlocked) skipDirect = false;
  }

  return candidates.some((r) => {
    if (skipDirect && !r.url) return false;
    const u = helpers.isUsable(r);
    if (u.ok) return true;
    if (u.reason === "sessions" || u.reason === "ip-sessions") {
      return helpers.hasEvictableVictim(r, u.reason === "ip-sessions");
    }
    return false;
  });
}

/** Smooth probe/TTFB latency samples while clamping extreme outliers. */
export function updateEwmaLatency(prev: number | null, sampleMs: number, alpha = 0.3): number {
  const clamped = Math.min(30_000, Math.max(1, sampleMs));
  if (prev == null || !Number.isFinite(prev) || prev <= 0) return Math.round(clamped);
  return Math.round(prev * (1 - alpha) + clamped * alpha);
}

/** Compute latency-first route desirability score (lower is better). */
export function scoreRoute(m: RouteMetrics, cfg: ScoringConfig): number {
  const latencyMs = Math.min(m.ewmaLatencyMs ?? 1500, 15_000);
  const activePenalty = m.active * 400;
  const rpmPenalty = cfg.routeRpm > 0 ? (m.rpm / cfg.routeRpm) * 300 : 0;
  const sessionPenalty = m.sessions * 40 + m.sameIpSessions * 20;
  const usageSpreadPenalty = Math.min(250, Math.max(0, m.requestsToday));
  const tierPenalty = Math.max(0, m.tier - 1) * 250;
  const reliabilityPenalty =
    m.failures * 1000 +
    m.probeFailures * 800 +
    (m.health === "unknown" ? 500 : 0) +
    (m.isHalfOpen ? 1500 : 0);
  const evictionPenalty = m.needsEviction
    ? 1200 - Math.min(300, (m.oldestIdleMs ?? 0) / 300_000)
    : 0;

  return (
    latencyMs +
    activePenalty +
    rpmPenalty +
    sessionPenalty +
    usageSpreadPenalty +
    tierPenalty +
    reliabilityPenalty +
    evictionPenalty
  );
}

/** Pick randomly within a narrow 100ms band around the lowest-latency route. */
export function pickCandidate<T extends { score: number }>(
  scored: T[],
  band = 100,
  maxBandSize = 2,
  rng = Math.random,
): T {
  const sorted = scored.slice().sort((a, b) => a.score - b.score);
  const best = sorted[0]!.score;
  const eligible = sorted
    .filter((item) => item.score <= best + band)
    .slice(0, Math.max(1, maxBandSize));
  return eligible[Math.floor(rng() * eligible.length)]!;
}

/** Return short wait duration for transient blocks, or null to fail fast. */
export function classifyWait(blocks: BlockInfo[], remainingMs: number): number | null {
  if (remainingMs <= 0) return null;
  let bestWait = Infinity;
  for (const b of blocks) {
    if (b.reason === "concurrency") {
      bestWait = Math.min(bestWait, Math.min(150, remainingMs));
    } else if (
      (b.reason === "rpm" || b.reason === "cooldown") &&
      b.waitMs != null &&
      b.waitMs > 0 &&
      b.waitMs <= remainingMs
    ) {
      bestWait = Math.min(bestWait, Math.min(b.waitMs, remainingMs, 250));
    }
  }
  return Number.isFinite(bestWait) ? Math.max(25, Math.ceil(bestWait)) : null;
}
