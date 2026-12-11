export interface RouteMetrics {
  tier: number;
  sessions: number;
  sameIpSessions: number;
  active: number;
  rpm: number;
  requestsToday: number;
  remainingToday: number;
  dailyRequestCap: number;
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
  dailyRequestCap: number;
}

export interface BlockInfo {
  reason: string;
  waitMs?: number;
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
  const rpmPenalty = (m.rpm / Math.max(1, cfg.routeRpm)) * 300;
  const sessionPenalty = m.sessions * 40 + m.sameIpSessions * 20;
  const cap = Math.max(1, cfg.dailyRequestCap);
  const quotaRatio = Math.min(1, m.requestsToday / cap);
  const nearExhaustionThreshold = Math.max(5, Math.floor(cap * 0.1));
  const quotaPenalty = quotaRatio * 250 + (m.remainingToday <= nearExhaustionThreshold ? 600 : 0);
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
    quotaPenalty +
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
