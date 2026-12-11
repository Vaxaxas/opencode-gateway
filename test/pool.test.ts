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
});
