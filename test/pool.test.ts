import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { EgressPool } from "../src/pool/pool.ts";
import { Store } from "../src/store.ts";
import { Logger } from "../src/util/log.ts";
import { utcDay } from "../src/util/text.ts";

function testConfig() {
  return {
    ...loadConfig(),
    proxies: [],
    proxyFile: undefined,
    egressMode: "direct" as const,
    allowDirect: true,
    probeIntervalMs: 0,
    maxConcurrentPerRoute: 1,
    maxSessionsPerRoute: 2,
    routeRpm: 1000,
    minRequestGapMs: 50,
    dailyRequestCap: 1000,
  };
}

describe("egress pool", () => {
  test("reserves a slot before yielding to another acquire", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(testConfig() as any, store, new Logger("none"));

    // Start both before either lease resolves. The old implementation checked
    // limits, awaited the gap, then incremented `active`, so both could pass.
    const firstPromise = pool.acquire({ sessionKey: "s1" });
    const second = pool.acquire({ sessionKey: "s2" });
    const first = await firstPromise;

    await Bun.sleep(75);
    expect(pool.list()[0]!.active).toBe(1);

    first.release({ ok: false, status: 499 });
    const secondLease = await second;
    expect(pool.list()[0]!.active).toBe(1);
    secondLease.release({ ok: false, status: 499 });

    store.close();
  });

  test("drops affinity for a route that is no longer configured", () => {
    const store = new Store(":memory:");
    store.setAffinity("old-session", "removed-proxy", 60_000);
    const pool = new EgressPool(testConfig() as any, store, new Logger("none"));
    expect(pool.routeCount).toBe(1);
    expect(store.getAffinity("old-session")).toBeNull();
    store.close();
  });

  test("merges the route fallback quota into the probed IP bucket", () => {
    const store = new Store(":memory:");
    const day = utcDay();
    const until = Date.now() + 3_600_000;
    store.incrementQuota("route:direct", day, 10, 5);
    store.blockQuota("route:direct", day, until);
    store.incrementQuota("v4:203.0.113.5", day, 1, 1);

    store.mergeQuota("route:direct", "v4:203.0.113.5");

    const merged = store.getQuota("v4:203.0.113.5", day)!;
    expect(merged.requests).toBe(2);
    expect(merged.tokensIn).toBe(11);
    expect(merged.tokensOut).toBe(6);
    expect(merged.blockedUntil).toBe(until);
    expect(store.getQuota("route:direct", day)).toBeNull();
    store.close();
  });

  test("reload updates label and country on reused routes", () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19999", country: "US" }],
      } as any,
      store,
      new Logger("none"),
    );
    pool.reload(
      [{ id: "renamed", label: "renamed", url: "http://127.0.0.1:19999", country: "DE" }],
      "proxy_only",
      false,
    );
    const route = pool.list()[0]!;
    expect(route.id).toBe("renamed");
    expect(route.label).toBe("renamed");
    expect(route.country).toBe("DE");
    store.close();
  });

  test("unhealthy pool returns 503 instead of 429 and ignores stale unhealthy when probing is disabled", async () => {
    const store = new Store(":memory:");
    store.saveRouteState({
      routeId: "direct",
      egressIp: "203.0.113.10",
      egressKey: "v4:203.0.113.10",
      country: "US",
      latencyMs: 50,
      healthy: 0,
      checkedAt: Date.now() - 10_000,
      lastError: "old error",
    });
    const recovered = new EgressPool(testConfig() as any, store, new Logger("none"));
    expect(recovered.isReady).toBe(true);
    const lease = await recovered.acquire({ sessionKey: "s1" });
    lease.release({ ok: false, status: 502, error: "bad gateway" });
    lease.release({ ok: false, status: 502, error: "bad gateway" }); // failures === 2 -> unhealthy
    await expect(recovered.acquire({ sessionKey: "s2" })).rejects.toMatchObject({ status: 503 });
    store.close();
  });

  test("moves a pinned session whose egress IP hit the daily quota", async () => {
    const store = new Store(":memory:");
    const now = Date.now();
    store.upsertSession({
      key: "s1",
      upstreamSessionId: "upstream-1",
      projectId: "project-1",
      createdAt: now,
      lastUsedAt: now,
      requestedModel: null,
      country: "US",
      routeId: "p1",
    });
    store.setAffinity("s1", "p1", 60_000);
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        lockCountry: true,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19996", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19995", country: "DE" },
        ],
      } as any,
      store,
      new Logger("none"),
    );
    store.blockQuota("route:p1", utcDay(), now + 3_600_000);

    // Existing sessions normally pass allowQuotaFailover=false to preserve
    // IP stickiness. Exhaustion must override it: staying pinned guarantees a
    // 429 until the UTC reset.
    const lease = await pool.acquire({ sessionKey: "s1", country: "US", allowQuotaFailover: false });
    expect(lease.route.id).toBe("p2");
    expect(store.getAffinity("s1")?.routeId).toBe("p2");
    expect(store.getSession("s1")?.country).toBe("DE");
    lease.release({ ok: false, status: 499 });
    store.close();
  });

  test("prefers another route in the same country after a quota-pinned move", async () => {
    const store = new Store(":memory:");
    store.setAffinity("s1", "p1", 60_000);
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        lockCountry: true,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19994", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19993", country: "US" },
          { id: "p3", label: "p3", url: "http://127.0.0.1:19992", country: "DE" },
        ],
      } as any,
      store,
      new Logger("none"),
    );
    store.blockQuota("route:p1", utcDay(), Date.now() + 3_600_000);

    const lease = await pool.acquire({ sessionKey: "s1", country: "US", allowQuotaFailover: false });
    expect(lease.route.id).toBe("p2");
    lease.release({ ok: false, status: 499 });
    store.close();
  });

  test("reports egress_quota_exhausted when every candidate IP is out", async () => {
    const store = new Store(":memory:");
    store.setAffinity("s1", "p1", 60_000);
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        lockCountry: true,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19991", country: "US" }],
      } as any,
      store,
      new Logger("none"),
    );
    store.blockQuota("route:p1", utcDay(), Date.now() + 3_600_000);

    await expect(pool.acquire({ sessionKey: "s1", country: "US", allowQuotaFailover: false })).rejects.toMatchObject({
      status: 429,
      code: "egress_quota_exhausted",
    });
    store.close();
  });

  test("moves a country-pinned session to another healthy route instead of 503", async () => {
    const store = new Store(":memory:");
    store.setAffinity("s1", "p1", 60_000);
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        lockCountry: true,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19998", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19997", country: "DE" },
        ],
      } as any,
      store,
      new Logger("none"),
    );
    const pinned = pool.list().find((r) => r.id === "p1")!;
    pinned.health = "unhealthy";
    pinned.cooldownUntil = Date.now() + 60_000;

    const lease = await pool.acquire({
      sessionKey: "s1",
      country: "US",
      allowQuotaFailover: true,
    });
    expect(lease.route.id).toBe("p2");
    expect(store.getAffinity("s1")?.routeId).toBe("p2");
    lease.release({ ok: false, status: 499 });
    store.close();
  });
});
