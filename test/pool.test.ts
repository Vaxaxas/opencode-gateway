import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.ts";
import { ModelRegistry } from "../src/models.ts";
import { EgressPool } from "../src/pool/pool.ts";
import { Store } from "../src/store.ts";
import { UpstreamRunner } from "../src/upstream/runner.ts";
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
    expect(Date.now() - started).toBeLessThan(300);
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
    const prevFile = process.env.PROXY_FILE;
    try {
      const filePath = join(dir, "proxies.txt");
      writeFileSync(filePath, "wg-1|http://127.0.0.1:19988|RO|1\nsocks-1|http://127.0.0.1:19989|US|2\n");
      process.env.PROXY_FILE = filePath;
      const cfg = loadConfig();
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
      if (prevFile === undefined) delete process.env.PROXY_FILE;
      else process.env.PROXY_FILE = prevFile;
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
          sessionId: "ses_1",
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
          sessionId: "ses_1",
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
    (globalThis as any).fetch = async (_input: unknown, init?: any) => {
      seenProxies.push(init?.proxy?.url ?? "direct");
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
      await Bun.sleep(20);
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
          sessionId: "ses_1",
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
    (globalThis as any).fetch = (_input: unknown, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          setTimeout(() => reject(new Error("late abort rejection")), 25);
        });
      });

    try {
      const registry = new ModelRegistry({ ...testConfig(), egressMode: "direct" } as any, new Logger("none"));
      await expect((registry as any).fetchWithDeadline(null, 15)).rejects.toThrow("models fetch timeout");
      await Bun.sleep(60);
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
});
