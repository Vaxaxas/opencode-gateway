import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.ts";
import { ModelRegistry } from "../src/models.ts";
import { EgressPool } from "../src/pool/pool.ts";
import { Store } from "../src/store.ts";
import { buildUpstreamRequest, getOrCreateSession } from "../src/routes/shared.ts";
import { bodyHasCliFingerprint, isExactMidnightGate429, UpstreamRunner } from "../src/upstream/runner.ts";
import { mintProjectId } from "../src/util/ids.ts";
import { Logger } from "../src/util/log.ts";
import { nextUtcMidnight, utcDay } from "../src/util/text.ts";

function testConfig() {
  return {
    ...loadConfig({}),
    proxies: [],
    proxyFile: undefined,
    egressMode: "direct" as const,
    allowDirect: true,
    probeIntervalMs: 0,
    maxConcurrentPerRoute: 1,
    maxSessionsPerRoute: 2,
    routeRpm: 1000,
    minRequestGapMs: 50,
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

    // Explicit allowQuotaFailover: true (or default cfg.quotaFailover) moves
    // a pinned session whose egress IP exhausted its daily quota.
    const lease = await pool.acquire({ sessionKey: "s1", country: "US", allowQuotaFailover: true });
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

    const lease = await pool.acquire({ sessionKey: "s1", country: "US", allowQuotaFailover: true });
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

  test("pinned session stays on its route and waits briefly on concurrency/RPM", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        maxConcurrentPerRoute: 1,
        acquireWaitMs: 600,
        minRequestGapMs: 0,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19981", country: "US", tier: 1 },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19982", country: "US", tier: 1 },
        ],
      } as any,
      store,
      new Logger("none"),
    );
    store.setAffinity("s1", "p1", 60_000);
    const first = await pool.acquire({ sessionKey: "s1", country: "US", allowQuotaFailover: true });
    expect(first.route.id).toBe("p1");

    setTimeout(() => first.release({ ok: true, status: 200, latencyMs: 50 }), 80);
    const second = await pool.acquire({ sessionKey: "s1", country: "US", allowQuotaFailover: true });
    expect(second.route.id).toBe("p1");
    second.release({ ok: false, status: 499 });
    store.close();
  });

  test("fails fast on terminal quota exhaustion without spinning 2.5s", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        acquireWaitMs: 2500,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19983", country: "US" }],
      } as any,
      store,
      new Logger("none"),
    );
    store.blockQuota("route:p1", utcDay(), Date.now() + 3_600_000);

    const started = Date.now();
    await expect(pool.acquire({ sessionKey: "s1" })).rejects.toMatchObject({
      status: 429,
      code: "egress_quota_exhausted",
    });
    expect(Date.now() - started).toBeLessThan(1000);
    store.close();
  });

  test("evicts oldest idle session in balanced mode and never evicts active or strict sessions", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        isolationMode: "balanced",
        maxSessionsPerRoute: 2,
        maxConcurrentPerRoute: 2,
        sessionIdleEvictMs: 100,
        minRequestGapMs: 0,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19984", country: "US" }],
      } as any,
      store,
      new Logger("none"),
    );

    const a = await pool.acquire({ sessionKey: "s-active" });
    const b = await pool.acquire({ sessionKey: "s-idle" });
    b.release({ ok: true, status: 200 });
    await Bun.sleep(130);

    // s-active is still in-flight, s-idle is idle past threshold -> evicts s-idle
    const c = await pool.acquire({ sessionKey: "s-new" });
    expect(c.route.id).toBe("p1");
    expect(store.getAffinity("s-idle")).toBeNull();
    expect(store.getAffinity("s-active")).not.toBeNull();
    a.release({ ok: false, status: 499 });
    c.release({ ok: false, status: 499 });
    store.close();

    // strict mode never evicts
    const strictStore = new Store(":memory:");
    const strictPool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        isolationMode: "strict",
        maxSessionsPerRoute: 1,
        maxConcurrentPerRoute: 1,
        sessionIdleEvictMs: 0,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19985", country: "US" }],
      } as any,
      strictStore,
      new Logger("none"),
    );
    const s1 = await strictPool.acquire({ sessionKey: "s1" });
    s1.release({ ok: true, status: 200 });
    await Bun.sleep(20);
    await expect(strictPool.acquire({ sessionKey: "s2" })).rejects.toMatchObject({ status: 429 });
    strictStore.close();
  });

  test("quota exhaustion clears affinities on the exhausted route", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19986", country: "US" }],
      } as any,
      store,
      new Logger("none"),
    );
    const lease = await pool.acquire({ sessionKey: "s1" });
    expect(store.getAffinity("s1")?.routeId).toBe("p1");
    lease.release({ ok: false, status: 429, quotaExhausted: true, retryAfterMs: 60_000 });
    expect(store.getAffinity("s1")).toBeNull();
    await expect(pool.acquire({ sessionKey: "s2" })).rejects.toMatchObject({ status: 429 });
    store.close();
  });

  test("routes have no local daily request cap and stay usable past 200 requests", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        minRequestGapMs: 0,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19985", country: "US" }],
      } as any,
      store,
      new Logger("none"),
    );
    for (let i = 0; i < 200; i++) {
      const lease = await pool.acquire({ sessionKey: "s-nocap" });
      lease.release({ ok: true, status: 200, latencyMs: 300 });
    }
    const routeStats = (pool.stats() as any).routes[0];
    expect(routeStats.requestsToday).toBe(200);
    expect(routeStats.blockedUntil).toBeNull();
    expect("remainingToday" in routeStats).toBe(false);
    const nextLease = await pool.acquire({ sessionKey: "s-nocap-2" });
    expect(nextLease.route.id).toBe("p1");
    nextLease.release({ ok: true, status: 200 });
    store.close();
  });

  test("half-open recovery restores a runtime-quarantined route after cooldown", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        maxSessionsPerRoute: 10,
        quarantineMs: 50,
        probeFailureThreshold: 2,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19987", country: "US" }],
      } as any,
      store,
      new Logger("none"),
    );
    const l1 = await pool.acquire({ sessionKey: "s1" });
    l1.release({ ok: false, status: 502, error: "bad gateway" });
    const l2 = await pool.acquire({ sessionKey: "s2" });
    l2.release({ ok: false, status: 502, error: "bad gateway" });
    expect(pool.list()[0]!.health).toBe("unhealthy");

    await Bun.sleep(70);
    const canary = await pool.acquire({ sessionKey: "s3" });
    expect(canary.route.id).toBe("p1");
    // Concurrent second request cannot enter while half-open canary is in flight
    await expect(pool.acquire({ sessionKey: "s4" })).rejects.toMatchObject({ status: 503 });
    canary.release({ ok: true, status: 200, latencyMs: 120 });
    expect(pool.list()[0]!.health).toBe("healthy");
    store.close();
  });

  test("parses 4-field proxies with tier and updates tier on reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-gw-pool-"));
    try {
      const filePath = join(dir, "proxies.txt");
      writeFileSync(filePath, "wg-1|http://127.0.0.1:19988|RO|1\nsocks-1|http://127.0.0.1:19989|US|2\n");
      const cfg = loadConfig({ PROXY_FILE: filePath });
      expect(cfg.proxies.map((p) => [p.id, p.country, p.tier])).toEqual([
        ["wg-1", "RO", 1],
        ["socks-1", "US", 2],
      ]);

      const store = new Store(":memory:");
      const pool = new EgressPool(
        { ...cfg, egressMode: "proxy_only", allowDirect: false, probeIntervalMs: 0 },
        store,
        new Logger("none"),
      );
      expect(pool.list().map((r) => [r.id, r.tier])).toEqual([
        ["wg-1", 1],
        ["socks-1", 2],
      ]);
      pool.reload(
        [{ id: "wg-1", label: "wg-1", url: "http://127.0.0.1:19988", country: "RO", tier: 3 }],
        "proxy_only",
        false,
      );
      expect(pool.list()[0]!.tier).toBe(3);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("anti-poisoning circuit breaker reverts midnight blocks on consecutive active 429s", async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      return new Response(
        JSON.stringify({
          error: { type: "FreeUsageLimitError", message: "Free usage limit reached" },
        }),
        { status: 429, headers: { "retry-after": "36000" } },
      );
    };

    const store = new Store(":memory:");
    try {
      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        maxAttempts: 3,
        quarantineMs: 30_000,
        minRequestGapMs: 0,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19971", country: "US", tier: 1 },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19972", country: "DE", tier: 1 },
          { id: "p3", label: "p3", url: "http://127.0.0.1:19973", country: "RO", tier: 1 },
        ],
      };
      const pool = new EgressPool(cfg as any, store, new Logger("none"));
      const day = utcDay();
      store.incrementQuota("route:p1", day);
      store.incrementQuota("route:p2", day);
      store.incrementQuota("route:p3", day);

      const runner = new UpstreamRunner(cfg as any, pool, new Logger("none"));
      const gen = runner.stream(
        {
          baseUrl: "http://mock-upstream",
          body: {},
          sessionCreatedAt: 1_797_366_000_000,
          projectId: "proj_1",
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-poison", model: "m", allowQuotaFailover: true },
      );

      await expect(gen.next()).rejects.toMatchObject({ status: 429 });
      expect(calls).toBe(2);
      const routes = (pool.stats() as any).routes as Array<any>;
      expect(routes.filter((r) => r.blockedUntil === null).length).toBe(3);
      expect(routes.filter((r) => r.cooldownUntil !== null).length).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("unproven routes hitting 429 remain blocked until UTC reset and fail over to 3rd route", async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      if (calls <= 2) {
        return new Response(
          JSON.stringify({
            error: { type: "FreeUsageLimitError", message: "Free usage limit reached" },
          }),
          { status: 429, headers: { "retry-after": "36000" } },
        );
      }
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const store = new Store(":memory:");
    try {
      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        maxAttempts: 3,
        minRequestGapMs: 0,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19974", country: "US", tier: 1 },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19975", country: "DE", tier: 1 },
          { id: "p3", label: "p3", url: "http://127.0.0.1:19976", country: "RO", tier: 1 },
        ],
      };
      const pool = new EgressPool(cfg as any, store, new Logger("none"));
      const runner = new UpstreamRunner(cfg as any, pool, new Logger("none"));
      const events: any[] = [];
      for await (const ev of runner.stream(
        {
          baseUrl: "http://mock-upstream",
          body: {},
          sessionCreatedAt: 1_797_366_000_000,
          projectId: "proj_1",
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-unproven", model: "m", allowQuotaFailover: true },
      )) {
        events.push(ev);
      }

      expect(calls).toBe(3);
      expect(events.some((e) => e.type === "text" && e.text === "ok")).toBe(true);
      const routes = (pool.stats() as any).routes as Array<any>;
      expect(routes.filter((r) => r.blockedUntil !== null).length).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("preferredProxyUrls orders healthy tier-1 routes ahead of tier-2 and skips unhealthy", () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        proxies: [
          { id: "s1", label: "s1", url: "http://127.0.0.1:19961", country: "US", tier: 2 },
          { id: "w-bad", label: "w-bad", url: "http://127.0.0.1:19962", country: "DE", tier: 1 },
          { id: "w-slow", label: "w-slow", url: "http://127.0.0.1:19963", country: "RO", tier: 1 },
          { id: "w-fast", label: "w-fast", url: "http://127.0.0.1:19964", country: "PL", tier: 1 },
        ],
      } as any,
      store,
      new Logger("none"),
    );
    const routes = pool.list();
    routes.find((r) => r.id === "s1")!.health = "healthy";
    routes.find((r) => r.id === "s1")!.ewmaLatencyMs = 200;
    routes.find((r) => r.id === "w-bad")!.health = "unhealthy";
    routes.find((r) => r.id === "w-slow")!.health = "healthy";
    routes.find((r) => r.id === "w-slow")!.ewmaLatencyMs = 1500;
    routes.find((r) => r.id === "w-fast")!.health = "healthy";
    routes.find((r) => r.id === "w-fast")!.ewmaLatencyMs = 400;

    expect(pool.preferredProxyUrls()).toEqual([
      "http://127.0.0.1:19964",
      "http://127.0.0.1:19963",
      "http://127.0.0.1:19961",
    ]);

    for (const r of routes) r.health = "unhealthy";
    expect(pool.preferredProxyUrls().length).toBe(4);
    store.close();
  });

  test("ModelRegistry uses preferred proxy callback and stops its timer on stop()", async () => {
    const origFetch = globalThis.fetch;
    const seenProxies: string[] = [];
    let markFetched!: () => void;
    const fetchedGate = new Promise<void>((resolve) => {
      markFetched = resolve;
    });
    (globalThis as any).fetch = async (_input: unknown, init?: any) => {
      seenProxies.push(init?.proxy?.url ?? "direct");
      markFetched();
      return new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash-free", name: "DS" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19965" }],
      };
      const registry = new ModelRegistry(cfg as any, new Logger("none"), () => [
        "http://127.0.0.1:19969",
      ]);
      registry.start();
      await fetchedGate;
      expect(seenProxies[0]).toBe("http://127.0.0.1:19969");
      registry.stop();
      expect((registry as any).refreshTimer).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("failover selects next lowest-latency route until all routes are cooled/blocked", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        lockCountry: true,
        minRequestGapMs: 0,
        proxies: [
          { id: "slow", label: "slow", url: "http://127.0.0.1:19951", country: "US", tier: 1 },
          { id: "fast", label: "fast", url: "http://127.0.0.1:19952", country: "DE", tier: 1 },
          { id: "mid", label: "mid", url: "http://127.0.0.1:19953", country: "RO", tier: 1 },
        ],
      } as any,
      store,
      new Logger("none"),
    );
    const routes = pool.list();
    for (const r of routes) r.health = "healthy";
    routes.find((r) => r.id === "slow")!.ewmaLatencyMs = 2500;
    routes.find((r) => r.id === "fast")!.ewmaLatencyMs = 400;
    routes.find((r) => r.id === "mid")!.ewmaLatencyMs = 1200;

    const l1 = await pool.acquire({ sessionKey: "s-lat" });
    expect(l1.route.id).toBe("fast");
    l1.release({ ok: false, status: 429, quotaExhausted: false }); // 15s rate_limit cooldown

    const l2 = await pool.acquire({ sessionKey: "s-lat", country: "DE" });
    expect(l2.route.id).toBe("mid");
    l2.release({ ok: false, status: 429, quotaExhausted: true, retryAfterMs: 60_000 });

    const l3 = await pool.acquire({ sessionKey: "s-lat", country: "RO" });
    expect(l3.route.id).toBe("slow");
    l3.release({ ok: false, status: 429, quotaExhausted: false });

    await expect(pool.acquire({ sessionKey: "s-lat", country: "US" })).rejects.toMatchObject({
      status: 429,
    });
    store.close();
  });

  test("pinned session hitting RPM moves to next lowest-latency route across countries", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        lockCountry: true,
        routeRpm: 1,
        acquireWaitMs: 500,
        minRequestGapMs: 0,
        proxies: [
          { id: "us-1", label: "us-1", url: "http://127.0.0.1:19954", country: "US", tier: 1 },
          { id: "de-fast", label: "de-fast", url: "http://127.0.0.1:19955", country: "DE", tier: 1 },
          { id: "jp-slow", label: "jp-slow", url: "http://127.0.0.1:19956", country: "JP", tier: 1 },
        ],
      } as any,
      store,
      new Logger("none"),
    );
    for (const r of pool.list()) r.health = "healthy";
    pool.list().find((r) => r.id === "us-1")!.ewmaLatencyMs = 300;
    pool.list().find((r) => r.id === "de-fast")!.ewmaLatencyMs = 500;
    pool.list().find((r) => r.id === "jp-slow")!.ewmaLatencyMs = 2000;

    const first = await pool.acquire({ sessionKey: "s-rpm" });
    expect(first.route.id).toBe("us-1");
    first.release({ ok: true, status: 200, latencyMs: 300 });

    // Second request immediately hits routeRpm=1 on us-1 -> fails over to de-fast (lowest latency)
    const second = await pool.acquire({ sessionKey: "s-rpm", country: "US" });
    expect(second.route.id).toBe("de-fast");
    second.release({ ok: true, status: 200, latencyMs: 500 });

    // Third request hits routeRpm=1 on de-fast -> fails over to jp-slow
    const third = await pool.acquire({ sessionKey: "s-rpm", country: "DE" });
    expect(third.route.id).toBe("jp-slow");
    third.release({ ok: true, status: 200, latencyMs: 2000 });

    // Now all 3 routes are at RPM=1 -> only now return 429
    await expect(pool.acquire({ sessionKey: "s-rpm", country: "JP" })).rejects.toMatchObject({
      status: 429,
    });
    store.close();
  });

  test("429 failover walks past maxAttempts until an uncooled route succeeds or all cool down", async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      if (calls <= 4) {
        return new Response(
          JSON.stringify({ error: { type: "rate_limit", message: "slow down" } }),
          { status: 429 },
        );
      }
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const store = new Store(":memory:");
    try {
      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        maxAttempts: 2,
        minRequestGapMs: 0,
        proxies: [
          { id: "r1", label: "r1", url: "http://127.0.0.1:19941", country: "US", tier: 1 },
          { id: "r2", label: "r2", url: "http://127.0.0.1:19942", country: "DE", tier: 1 },
          { id: "r3", label: "r3", url: "http://127.0.0.1:19943", country: "RO", tier: 1 },
          { id: "r4", label: "r4", url: "http://127.0.0.1:19944", country: "PL", tier: 1 },
          { id: "r5", label: "r5", url: "http://127.0.0.1:19945", country: "CA", tier: 2 },
        ],
      };
      const pool = new EgressPool(cfg as any, store, new Logger("none"));
      const latencies = [100, 200, 300, 400, 1200];
      pool.list().forEach((r, idx) => {
        r.health = "healthy";
        r.ewmaLatencyMs = latencies[idx]!;
      });

      const runner = new UpstreamRunner(cfg as any, pool, new Logger("none"));
      const events: any[] = [];
      for await (const ev of runner.stream(
        {
          baseUrl: "http://mock-upstream",
          body: {},
          sessionCreatedAt: 1_797_366_000_000,
          projectId: "proj_1",
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-walk", model: "m", allowQuotaFailover: true },
      )) {
        events.push(ev);
      }

      expect(calls).toBe(5);
      expect(events.some((e) => e.type === "text" && e.text === "ok")).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("ModelRegistry.fetchWithDeadline swallows async abort rejection after deadline timeout", async () => {
    const origFetch = globalThis.fetch;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    let rejectLate!: (err: Error) => void;
    let markAborted!: () => void;
    const abortedGate = new Promise<void>((resolve) => {
      markAborted = resolve;
    });
    (globalThis as any).fetch = (_input: unknown, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        rejectLate = reject;
        init?.signal?.addEventListener("abort", () => {
          markAborted();
        });
      });

    try {
      const registry = new ModelRegistry({ ...testConfig(), egressMode: "direct" } as any, new Logger("none"));
      await expect((registry as any).fetchCatalogJson(null, 20)).rejects.toThrow("models fetch timeout");
      await abortedGate;
      rejectLate(new Error("late abort rejection"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled.length).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      globalThis.fetch = origFetch;
    }
  });

  test("loadRoutes and reload prune persisted affinities on quota-blocked routes", () => {
    const store = new Store(":memory:");
    const blockedUntil = Date.now() + 3600_000;
    store.blockQuota("route:p-blocked", utcDay(), blockedUntil);
    store.setAffinity("s-stale-init", "p-blocked", 600_000);
    store.setAffinity("s-keep-init", "p-open", 600_000);

    const cfg = {
      ...testConfig(),
      egressMode: "proxy_only" as const,
      allowDirect: false,
      proxies: [
        { id: "p-blocked", label: "p-blocked", url: "http://127.0.0.1:19931", country: "US", tier: 1 },
        { id: "p-open", label: "p-open", url: "http://127.0.0.1:19932", country: "DE", tier: 1 },
      ],
    };
    const pool = new EgressPool(cfg as any, store, new Logger("none"));
    expect(store.getAffinity("s-stale-init")).toBeNull();
    expect(store.getAffinity("s-keep-init")?.routeId).toBe("p-open");

    store.blockQuota("route:p-open", utcDay(), blockedUntil);
    pool.reload(cfg.proxies, "proxy_only", false);
    expect(store.getAffinity("s-keep-init")).toBeNull();
    store.close();
  });

  test("4xx upstream responses do not increment route failures or quarantine healthy routes", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        maxSessionsPerRoute: 10,
        minRequestGapMs: 0,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19921", country: "US" }],
      } as any,
      store,
      new Logger("none"),
    );

    for (const status of [400, 401, 403, 404, 422]) {
      const lease = await pool.acquire({ sessionKey: `s-${status}` });
      lease.release({ ok: false, status, error: `client/gate ${status}` });
    }
    const route = pool.list()[0]!;
    expect(route.failures).toBe(0);
    expect(route.cooldownUntil).toBe(0);
    expect(route.health).toBe("healthy");

    // Verify UpstreamRunner on 403 FreeTierError throws free_tier_gate without quarantining
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async () =>
      new Response(JSON.stringify({ error: { message: "FreeTierError: only be used from within OpenCode" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    try {
      const runner = new UpstreamRunner(
        { ...testConfig(), egressMode: "proxy_only", allowDirect: false, minRequestGapMs: 0, proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19921", country: "US" }] } as any,
        pool,
        new Logger("none"),
      );
      const gen = runner.stream(
        {
          baseUrl: "http://mock-upstream",
          body: {},
          sessionCreatedAt: 1_797_366_000_000,
          projectId: "proj_1",
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-403", model: "m" },
      );
      await expect(gen.next()).rejects.toMatchObject({ status: 403, code: "free_tier_gate" });
      expect(route.failures).toBe(0);
      expect(route.health).toBe("healthy");
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("hasAlternative excludes direct in auto mode when proxies exist", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "auto",
        allowDirect: true,
        routeRpm: 1,
        acquireWaitMs: 50,
        minRequestGapMs: 0,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19922", country: "US" }],
      } as any,
      store,
      new Logger("none"),
    );

    expect(pool.hasAlternative("s1", new Set(["p1"]))).toBe(false);
    const first = await pool.acquire({ sessionKey: "s1" });
    expect(first.route.id).toBe("p1");
    first.release({ ok: true, status: 200, latencyMs: 50 });

    // Second request hits RPM=1 on p1 -> must NOT jump to direct on RPM load
    await expect(pool.acquire({ sessionKey: "s1" })).rejects.toMatchObject({ status: 429 });
    expect(store.getAffinity("s1")?.routeId).toBe("p1");
    store.close();
  });

  test("allowQuotaFailover=false and cfg.quotaFailover=false prevent cross-country quota failover", async () => {
    const store = new Store(":memory:");
    store.setAffinity("s-opt", "p1", 60_000);
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        lockCountry: true,
        quotaFailover: true,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19923", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19924", country: "DE" },
        ],
      } as any,
      store,
      new Logger("none"),
    );
    store.blockQuota("route:p1", utcDay(), Date.now() + 3_600_000);

    await expect(
      pool.acquire({ sessionKey: "s-opt", country: "US", allowQuotaFailover: false }),
    ).rejects.toMatchObject({ status: 429, code: "egress_quota_exhausted" });
    expect(store.getAffinity("s-opt")?.routeId).toBe("p1");

    // Also verify cfg.quotaFailover=false when option is omitted
    const store2 = new Store(":memory:");
    store2.setAffinity("s-cfg", "p1", 60_000);
    const pool2 = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        lockCountry: true,
        quotaFailover: false,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19925", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19926", country: "DE" },
        ],
      } as any,
      store2,
      new Logger("none"),
    );
    store2.blockQuota("route:p1", utcDay(), Date.now() + 3_600_000);

    await expect(pool2.acquire({ sessionKey: "s-cfg", country: "US" })).rejects.toMatchObject({
      status: 429,
      code: "egress_quota_exhausted",
    });
    expect(store2.getAffinity("s-cfg")?.routeId).toBe("p1");

    // Also verify UpstreamRunner honors allowQuotaFailover=false on 429 even when cfg.quotaFailover=true
    const origFetch = globalThis.fetch;
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      return new Response(
        JSON.stringify({ error: { type: "FreeUsageLimitError", message: "quota hit" } }),
        { status: 429 },
      );
    };
    try {
      const store3 = new Store(":memory:");
      const cfg3 = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        quotaFailover: true,
        minRequestGapMs: 0,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19927", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19928", country: "DE" },
        ],
      };
      const pool3 = new EgressPool(cfg3 as any, store3, new Logger("none"));
      const runner = new UpstreamRunner(cfg3 as any, pool3, new Logger("none"));
      const gen = runner.stream(
        {
          baseUrl: "http://mock-upstream",
          body: {},
          sessionCreatedAt: 1_797_366_000_000,
          projectId: "proj_1",
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-runner-no-fo", model: "m", allowQuotaFailover: false },
      );
      await expect(gen.next()).rejects.toMatchObject({ status: 429 });
      expect(calls).toBe(1);
      store3.close();
    } finally {
      globalThis.fetch = origFetch;
      store.close();
      store2.close();
    }
  });

  test("UpstreamRunner handles pre-content chunk.error, early gen.return(), 5xx failover, and 499 abort", async () => {
    const origFetch = globalThis.fetch;
    const store = new Store(":memory:");
    const cfg = {
      ...testConfig(),
      egressMode: "proxy_only" as const,
      allowDirect: false,
      maxAttempts: 2,
      minRequestGapMs: 0,
      proxies: [
        { id: "p1", label: "p1", url: "http://127.0.0.1:19911", country: "US", tier: 1 },
        { id: "p2", label: "p2", url: "http://127.0.0.1:19912", country: "DE", tier: 1 },
      ],
    };
    const reqSpec = {
      baseUrl: "http://mock-upstream",
      body: {},
      sessionCreatedAt: 1_797_366_000_000,
      projectId: "proj_1",
      apiKey: "public",
      userAgent: "opencode/latest/2.4.3/cli",
      headerTimeoutMs: 5000,
      chunkTimeoutMs: 5000,
      totalTimeoutMs: 5000,
    };

    try {
      // 1. Pre-content SSE chunk.error with immediate break -> failures++ and countQuota=false
      const pool1 = new EgressPool(cfg as any, store, new Logger("none"));
      pool1.list().forEach((r, i) => {
        r.health = "healthy";
        r.ewmaLatencyMs = i === 0 ? 100 : 1000;
      });
      (globalThis as any).fetch = async () =>
        new Response('data: {"error":{"message":"overloaded","status":503}}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      const runner1 = new UpstreamRunner(cfg as any, pool1, new Logger("none"));
      const evs1: any[] = [];
      for await (const ev of runner1.stream(reqSpec, { sessionKey: "s-err", model: "m" })) {
        evs1.push(ev);
        if (ev.type === "error") break;
      }
      expect(evs1).toEqual([{ type: "error", message: "overloaded", status: 503 }]);
      const p1 = pool1.list().find((r) => r.id === "p1")!;
      expect(p1.failures).toBe(1);
      expect(store.getQuota("route:p1", utcDay())?.requests ?? 0).toBe(0);

      // 2. Early consumer gen.return() -> aborts fetch signal, releases 499, counts quota, resets active=0
      let abortedFetch = false;
      (globalThis as any).fetch = async (_url: unknown, init?: { signal?: AbortSignal }) => {
        init?.signal?.addEventListener("abort", () => {
          abortedFetch = true;
        });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(
              enc.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'),
            );
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      };
      const p2 = pool1.list().find((r) => r.id === "p2")!;
      const gen2 = runner1.stream(reqSpec, { sessionKey: "s-early", model: "m" });
      const first = await gen2.next();
      expect(first.value).toEqual({ type: "text", text: "first" });
      await gen2.return(undefined as any);
      expect(abortedFetch).toBe(true);
      expect(p2.active).toBe(0);
      expect(p2.failures).toBe(0);
      expect(store.getQuota("route:p2", utcDay())?.requests).toBe(1);

      // 3. 5xx failover to second route + client abort 499
      const store2 = new Store(":memory:");
      const pool2 = new EgressPool(cfg as any, store2, new Logger("none"));
      pool2.list().forEach((r, i) => {
        r.health = "healthy";
        r.ewmaLatencyMs = i === 0 ? 100 : 1000;
      });
      let n = 0;
      (globalThis as any).fetch = async () => {
        n++;
        if (n === 1) {
          return new Response(JSON.stringify({ error: { message: "bad gateway" } }), { status: 502 });
        }
        return new Response('data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };
      const runner2 = new UpstreamRunner(cfg as any, pool2, new Logger("none"));
      const evs2: any[] = [];
      for await (const ev of runner2.stream(reqSpec, { sessionKey: "s-5xx", model: "m" })) {
        evs2.push(ev);
      }
      expect(n).toBe(2);
      expect(evs2.some((e) => e.type === "text" && e.text === "recovered")).toBe(true);
      expect(pool2.list()[0]!.failures).toBe(1);

      const abortCtrl = new AbortController();
      abortCtrl.abort();
      (globalThis as any).fetch = async (_u: unknown, init?: { signal?: AbortSignal }) => {
        if (init?.signal?.aborted) throw new Error("aborted");
        return new Response("", { status: 200 });
      };
      const genAbort = runner2.stream(reqSpec, { sessionKey: "s-abort", model: "m", signal: abortCtrl.signal });
      await expect(genAbort.next()).rejects.toMatchObject({ status: 499, code: "cancelled" });
      expect(pool2.list()[1]!.failures).toBe(0);
      store2.close();
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("non-quota 429 defaults Retry-After to 15s, respects longer header, and revert throws quarantineMs", async () => {
    const origFetch = globalThis.fetch;
    const store = new Store(":memory:");
    try {
      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        quarantineMs: 45_000,
        minRequestGapMs: 0,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19913", country: "US" }],
      };
      const pool = new EgressPool(cfg as any, store, new Logger("none"));
      const runner = new UpstreamRunner(cfg as any, pool, new Logger("none"));

      // Missing Retry-After on non-quota 429 -> retryAfterMs = 15_000 (not midnight)
      (globalThis as any).fetch = async () =>
        new Response(JSON.stringify({ error: { type: "rate_limit", message: "slow down" } }), { status: 429 });
      const gen = runner.stream(
        {
          baseUrl: "http://mock-upstream",
          body: {},
          sessionCreatedAt: 1_797_366_000_000,
          projectId: "proj_1",
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-rl", model: "m" },
      );
      await expect(gen.next()).rejects.toMatchObject({ status: 429, retryAfterMs: 15_000 });

      // Explicit Retry-After: 30 -> route cooldown >= 30s
      const before = Date.now();
      const l = await (async () => {
        pool.list()[0]!.cooldownUntil = 0;
        return pool.acquire({ sessionKey: "s-rl-2" });
      })();
      l.release({ ok: false, status: 429, quotaExhausted: false, retryAfterMs: 30_000 });
      expect(pool.list()[0]!.cooldownUntil - before).toBeGreaterThanOrEqual(29_500);

      // Anti-poisoning revert throws quarantineMs
      const store2 = new Store(":memory:");
      const cfg2 = {
        ...cfg,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19914", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19915", country: "DE" },
        ],
      };
      const pool2 = new EgressPool(cfg2 as any, store2, new Logger("none"));
      store2.incrementQuota("route:p1", utcDay());
      store2.incrementQuota("route:p2", utcDay());
      (globalThis as any).fetch = async () =>
        new Response(
          JSON.stringify({ error: { type: "FreeUsageLimitError", message: "limit" } }),
          { status: 429, headers: { "retry-after": "36000" } },
        );
      const runner2 = new UpstreamRunner(cfg2 as any, pool2, new Logger("none"));
      const gen2 = runner2.stream(
        {
          baseUrl: "http://mock-upstream",
          body: {},
          sessionCreatedAt: 1_797_366_000_000,
          projectId: "proj_1",
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-ap", model: "m" },
      );
      await expect(gen2.next()).rejects.toMatchObject({ status: 429, retryAfterMs: 45_000 });
      store2.close();
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("probe preserves rate_limit cooldown, respects threshold, discards stale failures, and reload queues follow-up probe", async () => {
    const origFetch = globalThis.fetch;
    const store = new Store(":memory:");
    try {
      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        probeIntervalMs: 60_000,
        probeFailureThreshold: 2,
        quarantineMs: 30_000,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19916", country: "US" }],
      };
      const pool = new EgressPool(cfg as any, store, new Logger("none"));
      const route = pool.list()[0]!;

      // 1. Successful probe preserves rate_limit cooldown
      route.cooldownUntil = Date.now() + 20_000;
      route.cooldownReason = "rate_limit";
      (globalThis as any).fetch = async (url: string) => {
        if (String(url).includes("trace")) return new Response("ip=198.51.100.1\nloc=US\n", { status: 200 });
        return new Response("{}", { status: 200 });
      };
      await pool.probeAll();
      expect(route.health).toBe("healthy");
      expect(route.cooldownReason).toBe("rate_limit");
      expect(route.cooldownUntil).toBeGreaterThan(Date.now());

      // Error cooldown IS cleared on probe success
      route.cooldownReason = "error";
      route.cooldownUntil = Date.now() + 20_000;
      await pool.probeAll();
      expect(route.cooldownReason).toBeNull();
      expect(route.cooldownUntil).toBe(0);

      // 2. Stale probe failure is discarded when live traffic succeeded while probe was in flight
      let releaseProbe!: () => void;
      (globalThis as any).fetch = async (url: string) => {
        if (String(url).includes("trace")) return new Response("ip=198.51.100.1\nloc=US\n", { status: 200 });
        return new Promise<Response>((resolve) => {
          releaseProbe = () => resolve(new Response("err", { status: 500 }));
        });
      };
      const probePromise = pool.probeAll();
      while (!releaseProbe) await Bun.sleep(2);
      const lease = await (async () => {
        route.cooldownUntil = 0;
        return pool.acquire({ sessionKey: "s-stale" });
      })();
      lease.release({ ok: true, status: 200, latencyMs: 40 });
      releaseProbe();
      await probePromise;
      expect(route.probeFailures).toBe(0);
      expect(route.health).toBe("healthy");

      // 3. Probe failure threshold requires 2 consecutive failures
      (globalThis as any).fetch = async () => new Response("err", { status: 500 });
      await pool.probeAll();
      expect(route.probeFailures).toBe(1);
      expect(route.health).toBe("healthy");
      await pool.probeAll();
      expect(route.probeFailures).toBe(2);
      expect(route.health).toBe("unhealthy");

      // 4. reload() during active probeAll() queues a follow-up probe for newly added routes
      let gate!: () => void;
      let pass = 0;
      (globalThis as any).fetch = async (url: string) => {
        if (pass === 0) {
          await new Promise<void>((resolve) => {
            gate = resolve;
          });
        }
        if (String(url).includes("trace")) return new Response("ip=198.51.100.2\nloc=DE\n", { status: 200 });
        return new Response("{}", { status: 200 });
      };
      const firstPass = pool.probeAll();
      while (!gate) await Bun.sleep(2);
      pass = 1;
      pool.reload(
        [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19916", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19917", country: "DE" },
        ],
        "proxy_only",
        false,
      );
      gate();
      await firstPass;
      const p2 = pool.list().find((r) => r.id === "p2")!;
      expect(p2.health).toBe("healthy");
      expect(p2.egressIp).toBe("198.51.100.2");
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("pool.drain() aborts in-flight probeAll() and skips store writes after stop()", async () => {
    const origFetch = globalThis.fetch;
    const store = new Store(":memory:");
    let markStarted!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let aborted = false;
    (globalThis as any).fetch = (_url: unknown, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        markStarted();
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });

    try {
      const pool = new EgressPool(
        {
          ...testConfig(),
          egressMode: "proxy_only",
          allowDirect: false,
          probeIntervalMs: 60_000,
          probeTimeoutMs: 5_000,
          proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19918", country: "US" }],
        } as any,
        store,
        new Logger("none"),
      );
      const probePromise = pool.probeAll();
      await startedGate;
      await pool.drain(1000);
      await probePromise;
      store.close();
      expect(aborted).toBe(true);
      expect(store.isClosed).toBe(true);
      expect(pool.list()[0]!.lastProbeAt).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("acquire honors AbortSignal, balanced eviction respects RPM, and pinned country waits when busy", async () => {
    const store = new Store(":memory:");
    const pool = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        lockCountry: true,
        isolationMode: "balanced",
        maxSessionsPerRoute: 1,
        maxConcurrentPerRoute: 1,
        sessionIdleEvictMs: 0,
        routeRpm: 1,
        acquireWaitMs: 300,
        minRequestGapMs: 0,
        proxies: [
          { id: "us-1", label: "us-1", url: "http://127.0.0.1:19919", country: "US" },
          { id: "de-1", label: "de-1", url: "http://127.0.0.1:19920", country: "DE" },
        ],
      } as any,
      store,
      new Logger("none"),
    );

    // 1. Pre-aborted signal returns 499 immediately
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(pool.acquire({ sessionKey: "s-abort", signal: ctrl.signal })).rejects.toMatchObject({
      status: 499,
      code: "cancelled",
    });

    // 2. Balanced LRU eviction must NOT evict idle s-us when us-1 is RPM-exhausted
    const l1 = await pool.acquire({ sessionKey: "s-us", country: "US" });
    expect(l1.route.id).toBe("us-1");
    l1.release({ ok: true, status: 200, latencyMs: 50 });

    const l2 = await pool.acquire({ sessionKey: "s-new-us", country: "US" });
    // us-1 is at RPM=1, so s-new-us fails over across country to de-1 WITHOUT evicting s-us
    expect(l2.route.id).toBe("de-1");
    expect(store.getAffinity("s-us")?.routeId).toBe("us-1");
    l2.release({ ok: true, status: 200, latencyMs: 50 });

    // 3. Pinned US session hitting brief concurrency stays on us-1 instead of jumping to DE
    const pool2 = new EgressPool(
      {
        ...testConfig(),
        egressMode: "proxy_only",
        allowDirect: false,
        lockCountry: true,
        maxConcurrentPerRoute: 1,
        routeRpm: 100,
        acquireWaitMs: 400,
        minRequestGapMs: 0,
        proxies: [
          { id: "us-1", label: "us-1", url: "http://127.0.0.1:19921", country: "US" },
          { id: "de-1", label: "de-1", url: "http://127.0.0.1:19922", country: "DE" },
        ],
      } as any,
      store,
      new Logger("none"),
    );
    store.setAffinity("s-pin", "us-1", 60_000);
    const holder = await pool2.acquire({ sessionKey: "s-pin", country: "US" });
    setTimeout(() => holder.release({ ok: true, status: 200, latencyMs: 40 }), 40);
    const waiter = await pool2.acquire({ sessionKey: "s-pin", country: "US" });
    expect(waiter.route.id).toBe("us-1");
    waiter.release({ ok: false, status: 499 });
    store.close();
  });

  test("UpstreamRunner: anti-poisoning preserves affinities, non-quota 429 fails over with allowQuotaFailover=false, empty apiKey uses public, and streamError keeps failure telemetry", async () => {
    const origFetch = globalThis.fetch;
    const store = new Store(":memory:");
    const reqSpec = {
      baseUrl: "http://mock-upstream",
      body: {},
      sessionCreatedAt: 1_797_366_000_000,
      projectId: "proj_1",
      apiKey: "",
      userAgent: "opencode/latest/2.4.3/cli",
      headerTimeoutMs: 5000,
      chunkTimeoutMs: 5000,
      totalTimeoutMs: 5000,
    };

    try {
      // 1. Anti-poisoning preserves existing affinities on lowUsageActive routes + sends Bearer public
      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        maxAttempts: 3,
        quarantineMs: 20_000,
        minRequestGapMs: 0,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19931", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19932", country: "DE" },
        ],
      };
      const pool1 = new EgressPool(cfg as any, store, new Logger("none"));
      const day = utcDay();
      store.incrementQuota("route:p1", day);
      store.incrementQuota("route:p2", day);
      store.setAffinity("keep-p1", "p1", 60_000);
      store.setAffinity("keep-p2", "p2", 60_000);
      // Reload into pool's affinity map
      const pool1b = new EgressPool(cfg as any, store, new Logger("none"));
      const authHeaders: string[] = [];
      (globalThis as any).fetch = async (_u: unknown, init?: any) => {
        authHeaders.push(String(init?.headers?.authorization ?? ""));
        return new Response(
          JSON.stringify({ error: { type: "FreeUsageLimitError", message: "limit" } }),
          { status: 429, headers: { "retry-after": "36000" } },
        );
      };
      const runner1 = new UpstreamRunner(cfg as any, pool1b, new Logger("none"));
      await expect(runner1.stream(reqSpec, { sessionKey: "s-ap2", model: "m" }).next()).rejects.toMatchObject({
        status: 429,
      });
      expect(authHeaders).toEqual(["Bearer public", "Bearer public"]);
      expect(store.getAffinity("keep-p1")?.routeId).toBe("p1");
      expect(store.getAffinity("keep-p2")?.routeId).toBe("p2");

      // 2. Non-quota rate-limit 429 still fails over when allowQuotaFailover=false; direct fallback works when allowDirect=true
      const store2 = new Store(":memory:");
      const cfg2 = {
        ...testConfig(),
        egressMode: "auto" as const,
        allowDirect: true,
        quotaFailover: false,
        minRequestGapMs: 0,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19933", country: "US" }],
      };
      const pool2 = new EgressPool(cfg2 as any, store2, new Logger("none"));
      let call2 = 0;
      (globalThis as any).fetch = async () => {
        call2++;
        if (call2 === 1) {
          return new Response(JSON.stringify({ error: { type: "rate_limit", message: "slow down" } }), { status: 429 });
        }
        return new Response('data: {"choices":[{"delta":{"content":"via-direct"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };
      const runner2 = new UpstreamRunner(cfg2 as any, pool2, new Logger("none"));
      const evs2: any[] = [];
      for await (const ev of runner2.stream(reqSpec, { sessionKey: "s-rl-direct", model: "m", allowQuotaFailover: false })) {
        evs2.push(ev);
      }
      expect(call2).toBe(2);
      expect(evs2.some((e) => e.type === "text" && e.text === "via-direct")).toBe(true);

      // 3. streamError after content keeps route.failures and lastError instead of resetting to 0/null
      const p1 = pool2.list().find((r) => r.id === "p1")!;
      p1.cooldownUntil = 0;
      p1.failures = 1;
      (globalThis as any).fetch = async () =>
        new Response(
          'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"error":{"message":"midstream fail"}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      const evs3: any[] = [];
      for await (const ev of runner2.stream(reqSpec, { sessionKey: "s-partial-err", model: "m" })) {
        evs3.push(ev);
      }
      expect(evs3.some((e) => e.type === "error")).toBe(true);
      expect(p1.failures).toBe(1);
      expect(p1.lastError).toBe("midstream fail");

      // 4. streamFailed preserves err.message in route.lastError
      (globalThis as any).fetch = async () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } });
      await expect(
        runner2.stream(reqSpec, { sessionKey: "s-html", model: "m", attempts: 1 }).next(),
      ).rejects.toMatchObject({ status: 502 });
      expect(p1.lastError).toContain("no SSE data");
      store2.close();
      void pool1;
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("exact UTC midnight gate-429 detection prevents pool poisoning without blocking real jittered quota 429s", async () => {
    const fixedNow = Date.UTC(2026, 11, 12, 6, 10, 0);
    const msToMid = nextUtcMidnight(fixedNow) - fixedNow;
    expect(isExactMidnightGate429(String(Math.round(msToMid / 1000)), msToMid, true, fixedNow)).toBe(true);
    expect(isExactMidnightGate429(String(Math.round(msToMid / 1000) + 1), msToMid + 1000, true, fixedNow)).toBe(true);
    expect(isExactMidnightGate429(String(Math.round(msToMid / 1000) + 90), msToMid + 90_000, true, fixedNow)).toBe(false);
    expect(isExactMidnightGate429(null, msToMid, true, fixedNow)).toBe(false);
    expect(isExactMidnightGate429(String(Math.round(msToMid / 1000)), msToMid, false, fixedNow)).toBe(false);

    const origFetch = globalThis.fetch;
    const reqSpec = {
      baseUrl: "http://mock-upstream",
      body: {},
      sessionCreatedAt: 1_797_366_000_000,
      projectId: "proj_gate",
      apiKey: "public",
      userAgent: "opencode/latest/2.4.3/cli",
      headerTimeoutMs: 5000,
      chunkTimeoutMs: 5000,
      totalTimeoutMs: 5000,
    };

    try {
      // 1. Fingerprint disabled (INJECT_ENV_BLOCK=0) + exact midnight 429: halt on attempt 1, 0 routes blocked.
      const store1 = new Store(":memory:");
      const cfg1 = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        injectEnvBlock: false,
        injectCoreTools: true,
        minRequestGapMs: 0,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19941", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19942", country: "DE" },
          { id: "p3", label: "p3", url: "http://127.0.0.1:19943", country: "JP" },
        ],
      };
      const pool1 = new EgressPool(cfg1 as any, store1, new Logger("none"));
      let calls1 = 0;
      (globalThis as any).fetch = async () => {
        calls1++;
        const exactSec = Math.round((nextUtcMidnight(Date.now()) - Date.now()) / 1000);
        return new Response(
          JSON.stringify({ error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }),
          { status: 429, headers: { "retry-after": String(exactSec) } },
        );
      };
      const runner1 = new UpstreamRunner(cfg1 as any, pool1, new Logger("none"));
      await expect(runner1.stream(reqSpec, { sessionKey: "s-gate-1", model: "m" }).next()).rejects.toMatchObject({
        status: 429,
        code: "free_tier_gate_429",
        retryAfterMs: 15_000,
      });
      expect(calls1).toBe(1);
      expect(pool1.list().every((r) => r.quotaUntil === 0 && r.cooldownUntil === 0)).toBe(true);

      // 1b. Paid UPSTREAM_API_KEY + exact midnight 429 is NOT misclassified as free_tier_gate_429.
      const paidReq = { ...reqSpec, apiKey: "sk-paid-account" };
      let paidCalls = 0;
      (globalThis as any).fetch = async () => {
        paidCalls++;
        const exactSec = Math.round((nextUtcMidnight(Date.now()) - Date.now()) / 1000);
        return new Response(
          JSON.stringify({ error: { type: "GoUsageLimitError", message: "Go usage limit reached" } }),
          { status: 429, headers: { "retry-after": String(exactSec) } },
        );
      };
      await expect(
        runner1.stream(paidReq, { sessionKey: "s-paid-429", model: "m", allowQuotaFailover: false }).next(),
      ).rejects.toMatchObject({
        status: 429,
        code: "rate_limit_exceeded",
      });
      expect(paidCalls).toBe(1);

      // 1c. bodyHasCliFingerprint checks actual payload (<env> + 5 core tools).
      expect(bodyHasCliFingerprint({})).toBe(false);
      expect(
        bodyHasCliFingerprint({
          messages: [{ role: "system", content: "<env>\n  Working directory: .\n</env>" }],
          tools: ["edit", "glob", "grep", "read", "shell"].map((name) => ({ type: "function", function: { name } })),
        }),
      ).toBe(true);
      store1.close();

      // 2. Fingerprint enabled + exact midnight 429 across routes: confirm on at most 2 routes, 0 routes poisoned.
      const store2 = new Store(":memory:");
      const cfg2 = { ...cfg1, injectEnvBlock: true, injectCoreTools: true };
      const pool2 = new EgressPool(cfg2 as any, store2, new Logger("none"));
      let calls2 = 0;
      (globalThis as any).fetch = async () => {
        calls2++;
        const exactSec = Math.round((nextUtcMidnight(Date.now()) - Date.now()) / 1000);
        return new Response(
          JSON.stringify({ error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }),
          { status: 429, headers: { "retry-after": String(exactSec) } },
        );
      };
      const runner2 = new UpstreamRunner(cfg2 as any, pool2, new Logger("none"));
      await expect(runner2.stream(reqSpec, { sessionKey: "s-gate-2", model: "m" }).next()).rejects.toMatchObject({
        status: 429,
        code: "free_tier_gate_429",
      });
      expect(calls2).toBe(2);
      expect(pool2.list().every((r) => r.quotaUntil === 0 && r.cooldownUntil === 0)).toBe(true);
      store2.close();

      // 3. Real per-IP quota 429 (jittered Retry-After past midnight) still blocks route 1 and fails over to route 2.
      const store3 = new Store(":memory:");
      const pool3 = new EgressPool(cfg2 as any, store3, new Logger("none"));
      let calls3 = 0;
      (globalThis as any).fetch = async () => {
        calls3++;
        if (calls3 === 1) {
          const jitteredSec = Math.round((nextUtcMidnight(Date.now()) - Date.now()) / 1000) + 900;
          return new Response(
            JSON.stringify({ error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }),
            { status: 429, headers: { "retry-after": String(jitteredSec) } },
          );
        }
        return new Response('data: {"choices":[{"delta":{"content":"ok-route2"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };
      const runner3 = new UpstreamRunner(cfg2 as any, pool3, new Logger("none"));
      const evs: any[] = [];
      for await (const ev of runner3.stream(reqSpec, { sessionKey: "s-real-jitter", model: "m" })) {
        evs.push(ev);
      }
      expect(calls3).toBe(2);
      expect(evs.some((e) => e.type === "text" && e.text === "ok-route2")).toBe(true);
      expect(pool3.list().filter((r) => r.quotaUntil > Date.now()).length).toBe(1);
      store3.close();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("guards against malformed Retry-After midnight false positive, in-band 4xx quarantine, and direct cross-country pre-check", async () => {
    // 1. Malformed Retry-After must NOT trigger isExactMidnightGate429
    const fixedNow = Date.UTC(2026, 11, 12, 6, 10, 0);
    const msToMid = nextUtcMidnight(fixedNow) - fixedNow;
    expect(isExactMidnightGate429("not-a-date", msToMid, true, fixedNow)).toBe(false);
    expect(isExactMidnightGate429("-10", msToMid, true, fixedNow)).toBe(false);

    // 2. In-band first-frame 4xx SSE error does NOT quarantine a healthy route
    const origFetch = globalThis.fetch;
    const store = new Store(":memory:");
    try {
      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        quarantineMs: 60_000,
        minRequestGapMs: 0,
        proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19951", country: "US" }],
      };
      const pool = new EgressPool(cfg as any, store, new Logger("none"));
      const runner = new UpstreamRunner(cfg as any, pool, new Logger("none"));
      (globalThis as any).fetch = async () =>
        new Response('data: {"error":{"message":"invalid prompt","status":400}}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      const events: any[] = [];
      for await (const ev of runner.stream(
        {
          baseUrl: "http://mock-upstream",
          body: {},
          sessionCreatedAt: 1_797_366_000_000,
          projectId: "proj_4xx",
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-inband-4xx", model: "m" },
      )) {
        events.push(ev);
      }
      expect(events).toEqual([{ type: "error", message: "invalid prompt", status: 400 }]);
      const route = pool.list()[0]!;
      expect(route.failures).toBe(0);
      expect(route.cooldownUntil).toBe(0);
      expect(route.health).not.toBe("unhealthy");

      // 2b. In-band first-frame SSE 429 (even with FreeUsageLimitError text) uses short
      // 15s cooldown (no midnight block) and fails over to the next egress route
      const storeInBand429 = new Store(":memory:");
      const cfg429 = {
        ...cfg,
        proxies: [
          { id: "ib1", label: "ib1", url: "http://127.0.0.1:19953", country: "US" },
          { id: "ib2", label: "ib2", url: "http://127.0.0.1:19954", country: "US" },
        ],
      };
      const pool429 = new EgressPool(cfg429 as any, storeInBand429, new Logger("none"));
      const runner429 = new UpstreamRunner(cfg429 as any, pool429, new Logger("none"));
      let ibCalls = 0;
      (globalThis as any).fetch = async () => {
        ibCalls++;
        if (ibCalls === 1) {
          return new Response('data: {"error":{"message":"FreeUsageLimitError: limit","status":429}}\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response('data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };
      const ibEvents: any[] = [];
      for await (const ev of runner429.stream(
        {
          baseUrl: "http://mock-upstream",
          body: {},
          sessionCreatedAt: 1_797_366_000_000,
          projectId: "proj_ib429",
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-inband-429", model: "m" },
      )) {
        ibEvents.push(ev);
      }
      expect(ibCalls).toBe(2);
      expect(ibEvents.some((e) => e.type === "text" && e.text === "recovered")).toBe(true);
      const cooled = pool429.list().filter((r) => r.cooldownUntil > Date.now());
      expect(cooled).toHaveLength(1);
      expect(cooled[0]!.quotaUntil).toBe(0);
      expect(cooled[0]!.cooldownReason).toBe("rate_limit");
      storeInBand429.close();
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }

    // 3. Cross-country pre-check in auto mode does not false-trigger on direct when proxy is only RPM-limited
    const store2 = new Store(":memory:");
    const pool2 = new EgressPool(
      {
        ...testConfig(),
        egressMode: "auto" as const,
        allowDirect: true,
        lockCountry: true,
        routeRpm: 1,
        acquireWaitMs: 60,
        minRequestGapMs: 0,
        proxies: [{ id: "us-only", label: "us-only", url: "http://127.0.0.1:19952", country: "US" }],
      } as any,
      store2,
      new Logger("none"),
    );
    const lease = await pool2.acquire({ sessionKey: "s-auto-us", country: "US" });
    expect(lease.route.id).toBe("us-only");
    lease.release({ ok: true, status: 200, latencyMs: 20 });

    const t0 = Date.now();
    await expect(pool2.acquire({ sessionKey: "s-auto-us", country: "US" })).rejects.toMatchObject({ status: 429 });
    // Should NOT have waited 2x acquireWaitMs or cleared the session affinity
    expect(Date.now() - t0).toBeLessThan(110);
    expect(store2.getAffinity("s-auto-us")?.routeId).toBe("us-only");
    store2.close();
  });

  test("anti-poisoning caps consecutive unproven quota 429s at 4, reverts ALL routes in the burst, and isolates default projectId per session", async () => {
    const origFetch = globalThis.fetch;
    const store = new Store(":memory:");
    try {
      // 1. 6 unproven (requests=0) routes all returning 65-min refusal 429s:
      // must stop at 4 hits and revert ALL 4 blocks to short cooldown instead of poisoning all 6.
      let calls = 0;
      (globalThis as any).fetch = async () => {
        calls++;
        return new Response(
          JSON.stringify({
            error: { type: "FreeUsageLimitError", message: "Free usage limit reached (utm_medium=refusal)" },
          }),
          { status: 429, headers: { "retry-after": "3900" } },
        );
      };
      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        maxAttempts: 3,
        quarantineMs: 25_000,
        minRequestGapMs: 0,
        proxies: [
          { id: "u1", label: "u1", url: "http://127.0.0.1:19981", country: "US", tier: 1 },
          { id: "u2", label: "u2", url: "http://127.0.0.1:19982", country: "DE", tier: 1 },
          { id: "u3", label: "u3", url: "http://127.0.0.1:19983", country: "JP", tier: 1 },
          { id: "u4", label: "u4", url: "http://127.0.0.1:19984", country: "SG", tier: 1 },
          { id: "u5", label: "u5", url: "http://127.0.0.1:19985", country: "GB", tier: 1 },
          { id: "u6", label: "u6", url: "http://127.0.0.1:19986", country: "FR", tier: 1 },
        ],
      };
      const pool = new EgressPool(cfg as any, store, new Logger("none"));
      const runner = new UpstreamRunner(cfg as any, pool, new Logger("none"));
      await expect(
        runner
          .stream(
            {
              baseUrl: "http://mock-upstream",
              body: {},
              sessionCreatedAt: 1_797_366_000_000,
              projectId: "proj_refusal",
              apiKey: "public",
              userAgent: "opencode/latest/2.4.3/cli",
              headerTimeoutMs: 5000,
              chunkTimeoutMs: 5000,
              totalTimeoutMs: 5000,
            },
            { sessionKey: "s-refusal-burst", model: "m", allowQuotaFailover: true },
          )
          .next(),
      ).rejects.toMatchObject({ status: 429 });
      expect(calls).toBe(4);
      const stats1 = (pool.stats() as any).routes as Array<any>;
      expect(stats1.every((r) => r.blockedUntil === null)).toBe(true);
      expect(stats1.filter((r) => r.cooldownUntil !== null)).toHaveLength(4);
      expect(stats1.filter((r) => r.cooldownUntil === null)).toHaveLength(2);

      // 2. Heavy route (req>=50) followed by 2 low-usage active routes: ALL 3 reverted (not only the 2 active)
      const store2 = new Store(":memory:");
      const cfg2 = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        maxAttempts: 3,
        quarantineMs: 25_000,
        minRequestGapMs: 0,
        proxies: [
          { id: "h1", label: "h1", url: "http://127.0.0.1:19987", country: "SG", tier: 1 },
          { id: "a1", label: "a1", url: "http://127.0.0.1:19988", country: "RO", tier: 1 },
          { id: "a2", label: "a2", url: "http://127.0.0.1:19989", country: "PL", tier: 1 },
        ],
      };
      const day = utcDay();
      for (let i = 0; i < 60; i++) store2.incrementQuota("route:h1", day);
      store2.incrementQuota("route:a1", day);
      store2.incrementQuota("route:a2", day);
      const pool2 = new EgressPool(cfg2 as any, store2, new Logger("none"));
      pool2.list().find((r) => r.id === "h1")!.ewmaLatencyMs = 100;
      pool2.list().find((r) => r.id === "a1")!.ewmaLatencyMs = 200;
      pool2.list().find((r) => r.id === "a2")!.ewmaLatencyMs = 300;
      const runner2 = new UpstreamRunner(cfg2 as any, pool2, new Logger("none"));
      await expect(
        runner2
          .stream(
            {
              baseUrl: "http://mock-upstream",
              body: {},
              sessionCreatedAt: 1_797_366_000_000,
              projectId: "proj_mix",
              apiKey: "public",
              userAgent: "opencode/latest/2.4.3/cli",
              headerTimeoutMs: 5000,
              chunkTimeoutMs: 5000,
              totalTimeoutMs: 5000,
            },
            { sessionKey: "s-mix-burst", model: "m", allowQuotaFailover: true },
          )
          .next(),
      ).rejects.toMatchObject({ status: 429 });
      const stats2 = (pool2.stats() as any).routes as Array<any>;
      expect(stats2.every((r) => r.blockedUntil === null)).toBe(true);
      expect(stats2.filter((r) => r.cooldownUntil !== null)).toHaveLength(3);
      store2.close();

      // 3. Default workdir "." produces distinct per-session projectId and migrates legacy shared "." rows
      const store3 = new Store(":memory:");
      const fakeCtx = { cfg: { ...testConfig(), opencodeWorkdir: "." }, store: store3 } as any;
      const sA = getOrCreateSession(fakeCtx, "sess-a", "deepseek-v4.1-flash-free", ".");
      const sB = getOrCreateSession(fakeCtx, "sess-b", "deepseek-v4.1-flash-free", ".");
      const sA2 = getOrCreateSession(fakeCtx, "sess-a", "deepseek-v4.1-flash-free", ".");
      expect(sA.projectId).toMatch(/^[0-9a-f]{40}$/);
      expect(sA.projectId).not.toBe(mintProjectId("."));
      expect(sA.projectId).not.toBe(sB.projectId);
      expect(sA2.projectId).toBe(sA.projectId);

      // Legacy session stuck on shared "." projectId migrates automatically on next touch
      store3.upsertSession({
        key: "sess-legacy",
        upstreamSessionId: "ses_leg",
        projectId: mintProjectId("."),
        createdAt: 1,
        lastUsedAt: 1,
        requestedModel: "m",
        country: null,
        routeId: null,
      });
      const migrated = getOrCreateSession(fakeCtx, "sess-legacy", "m", ".");
      expect(migrated.projectId).toBe(mintProjectId("session:sess-legacy"));
      expect(store3.getSession("sess-legacy")?.projectId).toBe(mintProjectId("session:sess-legacy"));
      store3.close();
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("cross-IP isolation rotates session/project/trace on failover, scopes explicit workdir per session, and filters prober by egressMode", async () => {
    const origFetch = globalThis.fetch;
    const store = new Store(":memory:");
    try {
      // 1. Per-attempt fresh traceparent/b3 + per-egress sessionId/projectId on failover vs same-egress stability
      const captured: Array<{
        proxy: string;
        session: string;
        project: string;
        traceparent: string;
        b3: string;
      }> = [];
      let failFirst = true;
      (globalThis as any).fetch = async (_url: string, init: any) => {
        const h = init.headers as Record<string, string>;
        captured.push({
          proxy: String(init.proxy?.url ?? "direct"),
          session: h["x-opencode-session"] ?? "",
          project: h["x-opencode-project"] ?? "",
          traceparent: h.traceparent ?? "",
          b3: h.b3 ?? "",
        });
        if (failFirst) {
          failFirst = false;
          return new Response(
            JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }),
            { status: 429, headers: { "content-type": "application/json", "retry-after": "3900" } },
          );
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        probeIntervalMs: 0,
        quarantineMs: 5_000,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19971", country: "US" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19972", country: "DE" },
        ],
      };
      const pool = new EgressPool(cfg as any, store, new Logger("none"));
      const routes = pool.list();
      routes[0]!.egressIp = "198.51.100.71";
      routes[0]!.egressKey = "v4:198.51.100.71";
      routes[0]!.latencyMs = 20;
      routes[0]!.ewmaLatencyMs = 20;
      routes[0]!.health = "healthy";
      routes[1]!.egressIp = "198.51.100.72";
      routes[1]!.egressKey = "v4:198.51.100.72";
      routes[1]!.latencyMs = 200;
      routes[1]!.ewmaLatencyMs = 200;
      routes[1]!.health = "healthy";

      const runner = new UpstreamRunner(cfg as any, pool, new Logger("none"));
      const fixedCreatedAt = Date.now() - 5_000;
      const runOnce = async () => {
        for await (const _ev of runner.stream(
          {
            baseUrl: "http://127.0.0.1:9/v1",
            body: {
              model: "m",
              stream: true,
              messages: [{ role: "system", content: "<env>\n  Working directory: .\n</env>" }],
              tools: ["edit", "glob", "grep", "read", "shell"].map((name) => ({ type: "function", function: { name } })),
            },
            sessionCreatedAt: fixedCreatedAt,
            projectId: mintProjectId("session:s-iso"),
            apiKey: "public",
            userAgent: "opencode/latest/2.4.3/cli",
            headerTimeoutMs: 5000,
            chunkTimeoutMs: 5000,
            totalTimeoutMs: 5000,
          },
          { sessionKey: "s-iso", model: "m", allowQuotaFailover: true },
        )) {
          // drain
        }
      };

      // Turn 1 fails over from p1 -> p2; Turn 2 sticks on p2.
      await runOnce();
      await runOnce();

      expect(captured).toHaveLength(3);
      const [att1, att2, turn2] = captured as [typeof captured[0], typeof captured[0], typeof captured[0]];
      expect(att1.proxy).not.toBe(att2.proxy);
      expect(att2.proxy).toBe(turn2.proxy);
      // Failover across IPs must emit disjoint session, millisecond prefix, project, traceparent, and b3
      expect(att1.session).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
      expect(att2.session).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
      expect(att1.project).toMatch(/^[0-9a-f]{40}$/);
      expect(att2.project).toMatch(/^[0-9a-f]{40}$/);
      expect(att1.session).not.toBe(att2.session);
      expect(att1.session.slice(4, 16)).not.toBe(att2.session.slice(4, 16));
      expect(att1.session.slice(4, 13)).not.toBe(att2.session.slice(4, 13));
      expect(att1.project).not.toBe(att2.project);
      expect(att1.traceparent).not.toBe(att2.traceparent);
      expect(att1.b3).not.toBe(att2.b3);
      // Same session staying on p2 keeps stable session + project, with fresh trace headers
      expect(turn2.session).toBe(att2.session);
      expect(turn2.project).toBe(att2.project);
      expect(turn2.traceparent).not.toBe(att2.traceparent);
      expect(turn2.b3).not.toBe(att2.b3);

      // 1b. F2: Pre-probe traffic latches identityScope so first probe discovery does not shift
      //     mid-conversation identity on the same IP, while an actual IP change rotates it immediately.
      const storeLatch = new Store(":memory:");
      let probeIp = "198.51.100.80";
      const latchCaptured: Array<{ session: string; project: string }> = [];
      (globalThis as any).fetch = async (url: string, init: any) => {
        if (String(url).includes("trace")) return new Response(`ip=${probeIp}\nloc=US\n`, { status: 200 });
        if (String(url).includes("/models")) return new Response("{}", { status: 200 });
        const h = init.headers as Record<string, string>;
        latchCaptured.push({
          session: h["x-opencode-session"] ?? "",
          project: h["x-opencode-project"] ?? "",
        });
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };
      const latchCfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        probeIntervalMs: 60_000,
        proxies: [{ id: "p-latch", label: "p-latch", url: "http://127.0.0.1:19979", country: "US" }],
      };
      const latchPool = new EgressPool(latchCfg as any, storeLatch, new Logger("none"));
      const latchRunner = new UpstreamRunner(latchCfg as any, latchPool, new Logger("none"));
      const runLatchTurn = async () => {
        for await (const _ev of latchRunner.stream(
          {
            baseUrl: "http://127.0.0.1:9/v1",
            body: { model: "m", stream: true },
            sessionCreatedAt: fixedCreatedAt,
            projectId: mintProjectId("session:s-latch"),
            apiKey: "public",
            userAgent: "opencode/latest/2.4.3/cli",
            headerTimeoutMs: 5000,
            chunkTimeoutMs: 5000,
            totalTimeoutMs: 5000,
          },
          { sessionKey: "s-latch", model: "m" },
        )) {
          // drain
        }
      };
      // Turn 1 before first probe (egressKey === null)
      await runLatchTurn();
      // First probe discovers 198.51.100.80 -> identity must NOT shift
      await latchPool.probeAll();
      await runLatchTurn();
      // Rotating proxy changes IP to 198.51.100.81 -> identity MUST rotate
      probeIp = "198.51.100.81";
      await latchPool.probeAll();
      await runLatchTurn();

      expect(latchCaptured).toHaveLength(3);
      expect(latchCaptured[1]!.session).toBe(latchCaptured[0]!.session);
      expect(latchCaptured[1]!.project).toBe(latchCaptured[0]!.project);
      expect(latchCaptured[2]!.session).not.toBe(latchCaptured[1]!.session);
      expect(latchCaptured[2]!.session.slice(4, 16)).not.toBe(latchCaptured[1]!.session.slice(4, 16));
      expect(latchCaptured[2]!.project).not.toBe(latchCaptured[1]!.project);
      storeLatch.close();

      // 1c. F3: buildUpstreamRequest never pre-populates stale session/project/trace headers
      const storeReq = new Store(":memory:");
      const reqCtx = { cfg: testConfig(), store: storeReq } as any;
      const reqSess = getOrCreateSession(reqCtx, "sess-base-hdrs", "m", ".");
      const builtReq = buildUpstreamRequest(reqCtx, reqSess, { model: "m" });
      expect((builtReq as any).sessionId).toBeUndefined();
      expect(builtReq.sessionCreatedAt).toBe(reqSess.createdAt);
      expect(builtReq.headers["x-opencode-session"]).toBeUndefined();
      expect(builtReq.headers["x-opencode-project"]).toBeUndefined();
      expect(builtReq.headers.traceparent).toBeUndefined();
      expect(builtReq.headers.b3).toBeUndefined();
      storeReq.close();

      // 1d. M1: route_state url_hash prevents reused route_id with a changed proxy URL
      //     from inheriting the old IP's egressKey, identityScope, or healthy status on restart or reload,
      //     while preserving matching URLs and legacy null-url_hash rows.
      const storeUrlHash = new Store(":memory:");
      const urlHashCaptured: Array<{ session: string; project: string }> = [];
      (globalThis as any).fetch = async (url: string, init: any) => {
        if (String(url).includes("trace")) return new Response("ip=198.51.100.88\nloc=JP\n", { status: 200 });
        if (String(url).includes("/models")) return new Response("{}", { status: 200 });
        const h = init.headers as Record<string, string>;
        urlHashCaptured.push({
          session: h["x-opencode-session"] ?? "",
          project: h["x-opencode-project"] ?? "",
        });
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };
      const baseHashCfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        probeIntervalMs: 60_000,
        proxies: [{ id: "p-reuse", label: "p-reuse", url: "http://127.0.0.1:19981", country: "JP" }],
      };
      const poolOld = new EgressPool(baseHashCfg as any, storeUrlHash, new Logger("none"));
      await poolOld.probeAll();
      const savedStates = storeUrlHash.loadRouteStates();
      expect(savedStates[0]?.urlHash).toMatch(/^[0-9a-f]{24}$/);

      // Send a turn on the original URL so we can compare wire identities
      const runnerOld = new UpstreamRunner(baseHashCfg as any, poolOld, new Logger("none"));
      for await (const _ev of runnerOld.stream(
        {
          baseUrl: "http://127.0.0.1:9/v1",
          body: { model: "m", stream: true },
          sessionCreatedAt: fixedCreatedAt,
          projectId: mintProjectId("session:s-reuse"),
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-reuse", model: "m" },
      )) {
        // drain
      }

      // Restart with the SAME URL -> trusted persisted state restored
      const poolSameUrl = new EgressPool(baseHashCfg as any, storeUrlHash, new Logger("none"));
      expect(poolSameUrl.list()[0]!.egressKey).toBe("v4:198.51.100.88");
      expect(poolSameUrl.list()[0]!.identityScope).toBe("v4:198.51.100.88");
      expect(poolSameUrl.list()[0]!.health).toBe("healthy");

      // Restart with SAME route_id but DIFFERENT URL -> old IP state MUST be ignored
      const changedUrlCfg = {
        ...baseHashCfg,
        proxies: [{ id: "p-reuse", label: "p-reuse", url: "http://127.0.0.1:19982", country: "DE" }],
      };
      const poolChanged = new EgressPool(changedUrlCfg as any, storeUrlHash, new Logger("none"));
      const changedRoute = poolChanged.list()[0]!;
      expect(changedRoute.egressIp).toBeNull();
      expect(changedRoute.egressKey).toBeNull();
      expect(changedRoute.identityScope).toBeNull();
      expect(changedRoute.country).toBe("DE");
      expect(changedRoute.health).toBe("unknown");

      // Pre-probe request on changed URL must NOT reuse old IP's session/project/timestamp
      const runnerChanged = new UpstreamRunner(changedUrlCfg as any, poolChanged, new Logger("none"));
      for await (const _ev of runnerChanged.stream(
        {
          baseUrl: "http://127.0.0.1:9/v1",
          body: { model: "m", stream: true },
          sessionCreatedAt: fixedCreatedAt,
          projectId: mintProjectId("session:s-reuse"),
          apiKey: "public",
          userAgent: "opencode/latest/2.4.3/cli",
          headerTimeoutMs: 5000,
          chunkTimeoutMs: 5000,
          totalTimeoutMs: 5000,
        },
        { sessionKey: "s-reuse", model: "m" },
      )) {
        // drain
      }
      expect(urlHashCaptured).toHaveLength(2);
      expect(urlHashCaptured[1]!.session).not.toBe(urlHashCaptured[0]!.session);
      expect(urlHashCaptured[1]!.session.slice(4, 16)).not.toBe(urlHashCaptured[0]!.session.slice(4, 16));
      expect(urlHashCaptured[1]!.project).not.toBe(urlHashCaptured[0]!.project);

      // Reload with SAME route_id but DIFFERENT URL -> also ignores old persisted IP state
      const poolReload = new EgressPool({ ...baseHashCfg, probeIntervalMs: 0 } as any, storeUrlHash, new Logger("none"));
      poolReload.reload(
        [{ id: "p-reuse", label: "p-reuse", url: "http://127.0.0.1:19983", country: "GB" }],
        "proxy_only",
        false,
      );
      const reloadedRoute = poolReload.list()[0]!;
      expect(reloadedRoute.egressKey).toBeNull();
      expect(reloadedRoute.identityScope).toBeNull();
      expect(reloadedRoute.country).toBe("GB");
      expect(reloadedRoute.health).toBe("unknown");

      // Legacy row with url_hash = null is trusted once on upgrade
      storeUrlHash.saveRouteState({
        routeId: "p-legacy-url",
        egressIp: "198.51.100.89",
        egressKey: "v4:198.51.100.89",
        country: "SG",
        latencyMs: 30,
        healthy: 1,
        checkedAt: Date.now(),
        lastError: null,
      });
      const poolLegacy = new EgressPool(
        {
          ...baseHashCfg,
          proxies: [{ id: "p-legacy-url", label: "p-legacy-url", url: "http://127.0.0.1:19984", country: "SG" }],
        } as any,
        storeUrlHash,
        new Logger("none"),
      );
      expect(poolLegacy.list()[0]!.egressKey).toBe("v4:198.51.100.89");
      expect(poolLegacy.list()[0]!.identityScope).toBe("v4:198.51.100.89");
      expect(poolLegacy.list()[0]!.health).toBe("healthy");
      storeUrlHash.close();

      // 2. Explicit workdir is also session-scoped (no shared projectId across sessions) + migrates legacy shared hash
      const store2 = new Store(":memory:");
      const fakeCtx = { cfg: { ...testConfig(), opencodeWorkdir: "/workspace/shared" }, store: store2 } as any;
      const wA = getOrCreateSession(fakeCtx, "sess-w1", "m", "/workspace/app");
      const wB = getOrCreateSession(fakeCtx, "sess-w2", "m", "/workspace/app");
      expect(wA.projectId).not.toBe(mintProjectId("/workspace/app"));
      expect(wA.projectId).not.toBe(wB.projectId);
      store2.upsertSession({
        key: "sess-w-legacy",
        upstreamSessionId: "ses_leg_w",
        projectId: mintProjectId("/workspace/app"),
        createdAt: 1,
        lastUsedAt: 1,
        requestedModel: "m",
        country: null,
        routeId: null,
      });
      const migratedW = getOrCreateSession(fakeCtx, "sess-w-legacy", "m", "/workspace/app");
      expect(migratedW.projectId).toBe(mintProjectId("session:sess-w-legacy:/workspace/app"));
      store2.close();

      // 3. RouteProber honors egressMode/allowDirect and probeEgress uses cfg.userAgent
      const probedTargets: Array<{ url: string; proxy: string; ua: string }> = [];
      (globalThis as any).fetch = async (url: string, init: any) => {
        probedTargets.push({
          url: String(url),
          proxy: init?.proxy === false ? "direct" : String(init?.proxy?.url ?? "direct"),
          ua: String(init?.headers?.["user-agent"] ?? ""),
        });
        if (String(url).includes("trace")) return new Response("ip=198.51.100.90\nloc=SG\n", { status: 200 });
        return new Response("{}", { status: 200 });
      };

      const storeDirect = new Store(":memory:");
      const directPool = new EgressPool(
        {
          ...testConfig(),
          egressMode: "direct" as const,
          allowDirect: true,
          probeIntervalMs: 60_000,
          userAgent: "opencode/latest/2.5.1/cli",
          proxies: [
            { id: "p1", label: "p1", url: "http://127.0.0.1:19973", country: "US" },
            { id: "p2", label: "p2", url: "http://127.0.0.1:19974", country: "DE" },
          ],
        } as any,
        storeDirect,
        new Logger("none"),
      );
      await directPool.probeAll();
      expect(probedTargets.length).toBeGreaterThan(0);
      expect(probedTargets.every((t) => t.proxy === "direct")).toBe(true);
      expect(probedTargets.every((t) => t.ua === "opencode/latest/2.5.1/cli")).toBe(true);
      storeDirect.close();

      probedTargets.length = 0;
      const storeAutoNoDirect = new Store(":memory:");
      const autoNoDirectPool = new EgressPool(
        {
          ...testConfig(),
          egressMode: "auto" as const,
          allowDirect: false,
          probeIntervalMs: 60_000,
          userAgent: "opencode/latest/2.5.1/cli",
          proxies: [{ id: "p1", label: "p1", url: "http://127.0.0.1:19975", country: "US" }],
        } as any,
        storeAutoNoDirect,
        new Logger("none"),
      );
      await autoNoDirectPool.probeAll();
      expect(probedTargets.length).toBeGreaterThan(0);
      expect(probedTargets.some((t) => t.proxy === "direct")).toBe(false);
      expect(probedTargets.every((t) => t.proxy === "http://127.0.0.1:19975")).toBe(true);
      storeAutoNoDirect.close();
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });

  test("rotates upstream x-opencode-session epoch on per-session quota 429 without blocking healthy egress IP, and fails over only if fresh epoch also hits 429", async () => {
    const origFetch = globalThis.fetch;
    const store = new Store(":memory:");
    try {
      const exhaustedSessions = new Set<string>();
      let ip1Exhausted = false;
      const wireCalls: Array<{ proxy: string; session: string; project: string }> = [];

      (globalThis as any).fetch = async (_url: string, init: any) => {
        const h = init.headers as Record<string, string>;
        const proxy = String(init.proxy?.url ?? "direct");
        const session = h["x-opencode-session"] ?? "";
        const project = h["x-opencode-project"] ?? "";
        wireCalls.push({ proxy, session, project });

        if ((proxy.endsWith("19991") && ip1Exhausted) || exhaustedSessions.has(session)) {
          return new Response(
            JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached" } }),
            { status: 429, headers: { "content-type": "application/json", "retry-after": "3800" } },
          );
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const cfg = {
        ...testConfig(),
        egressMode: "proxy_only" as const,
        allowDirect: false,
        probeIntervalMs: 0,
        minRequestGapMs: 0,
        routeRpm: 0,
        maxConcurrentPerRoute: 0,
        maxSessionsPerRoute: 0,
        proxies: [
          { id: "p1", label: "p1", url: "http://127.0.0.1:19991", country: "SG" },
          { id: "p2", label: "p2", url: "http://127.0.0.1:19992", country: "JP" },
        ],
      };
      const pool = new EgressPool(cfg as any, store, new Logger("none"));
      const [r1, r2] = pool.list() as [any, any];
      r1.egressIp = "198.51.100.91";
      r1.egressKey = "v4:198.51.100.91";
      r1.latencyMs = 15;
      r1.ewmaLatencyMs = 15;
      r1.health = "healthy";
      r2.egressIp = "198.51.100.92";
      r2.egressKey = "v4:198.51.100.92";
      r2.latencyMs = 120;
      r2.ewmaLatencyMs = 120;
      r2.health = "healthy";

      const runner = new UpstreamRunner(cfg as any, pool, new Logger("none"));
      const createdAt = 1_797_366_000_000;
      const runTurn = async () => {
        const chunks: string[] = [];
        for await (const ev of runner.stream(
          {
            baseUrl: "http://127.0.0.1:9/v1",
            body: {
              model: "m",
              stream: true,
              messages: [{ role: "system", content: "<env>\n  Working directory: .\n</env>" }],
              tools: ["edit", "glob", "grep", "read", "shell"].map((name) => ({ type: "function", function: { name } })),
            },
            sessionCreatedAt: createdAt,
            projectId: mintProjectId("session:s-epoch"),
            apiKey: "public",
            userAgent: "opencode/latest/2.4.3/cli",
            headerTimeoutMs: 5000,
            chunkTimeoutMs: 5000,
            totalTimeoutMs: 5000,
          },
          { sessionKey: "s-epoch", model: "m", allowQuotaFailover: true },
        )) {
          if (ev.type === "text") chunks.push(ev.text);
        }
        return chunks.join("");
      };

      // Turn 1 succeeds on p1 (epoch 0).
      expect(await runTurn()).toBe("ok");
      expect(wireCalls).toHaveLength(1);
      const ep0Session = wireCalls[0]!.session;

      // Upstream marks ep0Session exhausted (per-session rolling 1h limit), while p1 IP itself is healthy.
      exhaustedSessions.add(ep0Session);

      // Turn 2 hits 429 on ep0Session -> rotates to epoch 1 on the SAME p1 IP -> succeeds without parking p1!
      expect(await runTurn()).toBe("ok");
      expect(wireCalls).toHaveLength(3);
      expect(wireCalls[1]!.proxy).toBe("http://127.0.0.1:19991");
      expect(wireCalls[1]!.session).toBe(ep0Session);
      expect(wireCalls[2]!.proxy).toBe("http://127.0.0.1:19991");
      expect(wireCalls[2]!.session).not.toBe(ep0Session);
      expect(wireCalls[2]!.session.slice(4, 16)).not.toBe(ep0Session.slice(4, 16));
      const ep1Session = wireCalls[2]!.session;
      const p1Stats = (pool.stats() as any).routes.find((r: any) => r.id === "p1");
      expect(p1Stats.blockedUntil).toBeNull();

      // Turn 3 continues directly on ep1Session without retrying ep0Session.
      expect(await runTurn()).toBe("ok");
      expect(wireCalls).toHaveLength(4);
      expect(wireCalls[3]!.session).toBe(ep1Session);

      // Now p1's IP itself is genuinely exhausted -> rotating ep1 -> ep2 on p1 ALSO gets 429 -> parks p1 and fails over to p2!
      ip1Exhausted = true;
      expect(await runTurn()).toBe("ok");
      expect(wireCalls).toHaveLength(7); // ep1 on p1 (429) -> ep2 on p1 (429, parks p1) -> p2 (200)
      expect(wireCalls[4]!.proxy).toBe("http://127.0.0.1:19991");
      expect(wireCalls[5]!.proxy).toBe("http://127.0.0.1:19991");
      expect(wireCalls[5]!.session).not.toBe(ep1Session);
      expect(wireCalls[6]!.proxy).toBe("http://127.0.0.1:19992");
      const p1StatsAfter = (pool.stats() as any).routes.find((r: any) => r.id === "p1");
      expect(p1StatsAfter.blockedUntil).toBeTruthy();
    } finally {
      globalThis.fetch = origFetch;
      store.close();
    }
  });
});
