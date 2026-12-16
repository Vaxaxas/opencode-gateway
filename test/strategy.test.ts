import { describe, expect, test } from "bun:test";
import {
  candidatePool,
  classifyWait,
  hasUsableAlternative,
  isRouteUsable,
  pickCandidate,
  pruneRpmWindow,
  scoreRoute,
  updateEwmaLatency,
} from "../src/pool/strategy.ts";
import type { Route } from "../src/pool/types.ts";

function makeRoute(overrides: Partial<Route> = {}): Route {
  return {
    id: "r1",
    url: "http://127.0.0.1:19001",
    label: "r1",
    tier: 1,
    configuredCountry: "US",
    egressIp: null,
    egressKey: null,
    identityScope: null,
    country: "US",
    latencyMs: 100,
    ewmaLatencyMs: 100,
    health: "healthy",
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
    ...overrides,
  };
}

describe("routing strategy", () => {
  const baseMetrics = {
    tier: 1,
    sessions: 0,
    sameIpSessions: 0,
    active: 0,
    rpm: 0,
    requestsToday: 0,
    ewmaLatencyMs: 500,
    health: "healthy" as const,
    failures: 0,
    probeFailures: 0,
    isHalfOpen: false,
    needsEviction: false,
  };
  const cfg = { routeRpm: 10 };

  test("prioritizes lowest latency first and prefers tier 1 on equal latency", () => {
    const t1 = scoreRoute({ ...baseMetrics, tier: 1 }, cfg);
    const t2 = scoreRoute({ ...baseMetrics, tier: 2 }, cfg);
    expect(t2 - t1).toBe(250);

    const fastT2 = scoreRoute({ ...baseMetrics, tier: 2, ewmaLatencyMs: 300 }, cfg);
    const slowT1 = scoreRoute({ ...baseMetrics, tier: 1, ewmaLatencyMs: 2500 }, cfg);
    expect(fastT2).toBeLessThan(slowT1);
  });

  test("applies gentle usage spread on equal latency without overriding latency priority", () => {
    const fresh = scoreRoute({ ...baseMetrics, requestsToday: 0 }, cfg);
    const busy = scoreRoute({ ...baseMetrics, requestsToday: 100 }, cfg);
    expect(busy).toBeGreaterThan(fresh);

    const fastUsed = scoreRoute({ ...baseMetrics, ewmaLatencyMs: 500, requestsToday: 250 }, cfg);
    const slowFresh = scoreRoute({ ...baseMetrics, ewmaLatencyMs: 1200, requestsToday: 0 }, cfg);
    expect(fastUsed).toBeLessThan(slowFresh);
  });

  test("penalizes active concurrency, sessions, RPM, and failures", () => {
    const clean = scoreRoute(baseMetrics, cfg);
    const busy = scoreRoute({ ...baseMetrics, active: 1, sessions: 2, rpm: 5 }, cfg);
    const shaky = scoreRoute({ ...baseMetrics, failures: 1, probeFailures: 1, isHalfOpen: true }, cfg);
    expect(busy).toBeGreaterThan(clean);
    expect(shaky).toBeGreaterThan(clean);
  });

  test("smooths latency via EWMA and clamps outliers", () => {
    expect(updateEwmaLatency(null, 500)).toBe(500);
    expect(updateEwmaLatency(1000, 2000, 0.3)).toBe(1300);
    expect(updateEwmaLatency(null, 120_000)).toBe(30_000);
    expect(updateEwmaLatency(null, 0)).toBe(1);
  });

  test("pickCandidate stays within narrow latency band around best route", () => {
    const picked = pickCandidate(
      [
        { id: "fast", score: 300 },
        { id: "close", score: 380 },
        { id: "degraded", score: 1500 },
      ],
      100,
      2,
      () => 0.99,
    );
    expect(picked.id).toBe("close");
  });

  test("classifyWait returns bounded sleep for transient limits and null for terminal blocks", () => {
    expect(classifyWait([{ reason: "quota", waitMs: 60_000 }], 2500)).toBeNull();
    expect(classifyWait([{ reason: "unhealthy", waitMs: 5000 }], 2500)).toBeNull();
    expect(classifyWait([{ reason: "sessions", waitMs: 500 }], 2500)).toBeNull();
    expect(classifyWait([{ reason: "rpm", waitMs: 10_000 }], 2500)).toBeNull();
    expect(classifyWait([{ reason: "concurrency", waitMs: 150 }], 2500)).toBe(150);
    expect(classifyWait([{ reason: "rpm", waitMs: 800 }], 2500)).toBe(250);
    expect(classifyWait([{ reason: "cooldown", waitMs: 10 }], 2500)).toBe(25);
  });

  test("isRouteUsable checks RPM before session-slot limits", () => {
    const now = Date.now();
    const r = makeRoute({ rpm: [now - 1000, now - 500] });
    const check = isRouteUsable(r, {
      cfg: {
        probeFailureThreshold: 2,
        probeIntervalMs: 0,
        maxConcurrentPerRoute: 2,
        maxSessionsPerRoute: 1,
        routeRpm: 2,
      },
      now,
      isPinned: false,
      quotaBlockedUntil: 0,
      sessionCount: 1,
      sameIpSessionCount: 1,
    });
    expect(check.ok).toBe(false);
    expect(check.reason).toBe("rpm");
    expect(pruneRpmWindow(makeRoute({ rpm: [now - 70_000, now - 100] }), now)).toBe(1);
  });

  test("candidatePool and hasUsableAlternative respect country lock and allowDirectFallback", () => {
    const p1 = makeRoute({ id: "p1", country: "US", quotaUntil: Date.now() + 60_000 });
    const p2 = makeRoute({ id: "p2", country: "DE" });
    const direct = makeRoute({ id: "direct", url: null, country: null });
    const cfg = { egressMode: "auto" as const, allowDirect: true, lockCountry: true };

    expect(candidatePool([p1, p2, direct], { sessionKey: "s1", country: "US" }, cfg).map((r) => r.id)).toEqual(["p1"]);
    expect(
      hasUsableAlternative([p1, direct], { sessionKey: "s1", exclude: new Set(["p1"]) }, cfg, {
        isUsable: (r) => ({ ok: r.id === "direct" }),
        hasEvictableVictim: () => false,
        allowDirectFallback: false,
      }),
    ).toBe(false);
    expect(
      hasUsableAlternative([p1, direct], { sessionKey: "s1", exclude: new Set(["p1"]) }, cfg, {
        isUsable: (r) => ({ ok: r.id === "direct" }),
        hasEvictableVictim: () => false,
        allowDirectFallback: true,
      }),
    ).toBe(true);
  });

  test("0 values disable routeRpm, maxConcurrentPerRoute, and maxSessionsPerRoute limits", () => {
    const now = Date.now();
    const busy = makeRoute({
      active: 50,
      rpm: Array.from({ length: 100 }, (_, i) => now - i * 100),
    });
    const check = isRouteUsable(busy, {
      cfg: {
        probeFailureThreshold: 2,
        probeIntervalMs: 0,
        maxConcurrentPerRoute: 0,
        maxSessionsPerRoute: 0,
        routeRpm: 0,
      },
      now,
      isPinned: false,
      quotaBlockedUntil: 0,
      sessionCount: 200,
      sameIpSessionCount: 200,
    });
    expect(check).toEqual({ ok: true, halfOpen: false });
    expect(
      scoreRoute(
        {
          tier: 1,
          sessions: 0,
          sameIpSessions: 0,
          active: 0,
          rpm: 100,
          requestsToday: 0,
          ewmaLatencyMs: 100,
          health: "healthy",
          failures: 0,
          probeFailures: 0,
          isHalfOpen: false,
          needsEviction: false,
        },
        { routeRpm: 0 },
      ),
    ).toBe(100);
  });
});
