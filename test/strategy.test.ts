import { describe, expect, test } from "bun:test";
import { classifyWait, pickCandidate, scoreRoute, updateEwmaLatency } from "../src/pool/strategy.ts";

describe("routing strategy", () => {
  const baseMetrics = {
    tier: 1,
    sessions: 0,
    sameIpSessions: 0,
    active: 0,
    rpm: 0,
    requestsToday: 0,
    remainingToday: 150,
    dailyRequestCap: 150,
    ewmaLatencyMs: 500,
    health: "healthy" as const,
    failures: 0,
    probeFailures: 0,
    isHalfOpen: false,
    needsEviction: false,
  };
  const cfg = { routeRpm: 10, dailyRequestCap: 150 };

  test("prefers tier 1 over tier 2 when otherwise equal", () => {
    const t1 = scoreRoute({ ...baseMetrics, tier: 1 }, cfg);
    const t2 = scoreRoute({ ...baseMetrics, tier: 2 }, cfg);
    expect(t2 - t1).toBe(20);
  });

  test("applies quota drain pressure and near-exhaustion cliff", () => {
    const fresh = scoreRoute({ ...baseMetrics, requestsToday: 0, remainingToday: 150 }, cfg);
    const half = scoreRoute({ ...baseMetrics, requestsToday: 75, remainingToday: 75 }, cfg);
    const cliff = scoreRoute({ ...baseMetrics, requestsToday: 145, remainingToday: 5 }, cfg);
    expect(half).toBeGreaterThan(fresh);
    expect(cliff).toBeGreaterThan(half + 25);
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

  test("pickCandidate stays within score band around best route", () => {
    const picked = pickCandidate(
      [
        { id: "fast", score: 10 },
        { id: "close", score: 14 },
        { id: "degraded", score: 45 },
      ],
      6,
      3,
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
});
