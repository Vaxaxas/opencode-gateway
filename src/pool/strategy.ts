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

/** Compute route desirability score (lower is better). */
export function scoreRoute(m: RouteMetrics, cfg: ScoringConfig): number {
  const tierPenalty = Math.max(0, m.tier - 1) * 20;
  const activePenalty = m.active * 30;
  const sessionPenalty = m.sessions * 14 + m.sameIpSessions * 10;
  const rpmPenalty = (m.rpm / Math.max(1, cfg.routeRpm)) * 20;
  const cap = Math.max(1, cfg.dailyRequestCap);
  const quotaRatio = Math.min(1, m.requestsToday / cap);
  const nearExhaustionThreshold = Math.max(5, Math.floor(cap * 0.1));
  const quotaPenalty = quotaRatio * 35 + (m.remainingToday <= nearExhaustionThreshold ? 25 : 0);
  const latencyPenalty = Math.min(m.ewmaLatencyMs ?? 800, 5000) / 250;
  const reliabilityPenalty =
    m.failures * 15 +
    m.probeFailures * 12 +
    (m.health === "unknown" ? 6 : 0) +
    (m.isHalfOpen ? 18 : 0);
  const evictionPenalty = m.needsEviction
    ? 40 - Math.min(10, (m.oldestIdleMs ?? 0) / 300_000)
    : 0;

  return (
    tierPenalty +
    activePenalty +
    sessionPenalty +
    rpmPenalty +
    quotaPenalty +
    latencyPenalty +
    reliabilityPenalty +
    evictionPenalty
  );
}

/** Pick randomly within a narrow score band around the best route. */
export function pickCandidate<T extends { score: number }>(
  scored: T[],
  band = 6,
  maxBandSize = 3,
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
