import { describe, expect, test } from "bun:test";
import { mintProjectId, mintSessionId } from "../src/util/ids.ts";
import { nextUtcMidnight, normalizeEgressIp, retryAfterToMs } from "../src/util/text.ts";
import { loadConfig } from "../src/config.ts";
import { buildEnvBlock } from "../src/identity.ts";

describe("identity", () => {
  test("session id matches the CLI shape, is stable, and keeps counter <= 63", () => {
    const a = mintSessionId("same-seed", 1_700_000_000_000);
    const b = mintSessionId("same-seed", 1_700_000_000_000);
    const c = mintSessionId("other-seed", 1_700_000_000_000);
    expect(a).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    for (let i = 0; i < 30; i++) {
      const id = mintSessionId(`seed-${i}`, 1_700_000_000_000 + i);
      const raw = BigInt("0x" + id.slice(4, 16));
      const counter = (~raw) & 0xfffn;
      expect(counter).toBeGreaterThanOrEqual(1n);
      expect(counter).toBeLessThanOrEqual(63n);
    }
  });

  test("project id is 40 lowercase hex", () => {
    expect(mintProjectId("workdir")).toMatch(/^[0-9a-f]{40}$/);
  });

  test("env block carries the gate markers", () => {
    const cfg = loadConfig();
    const block = buildEnvBlock(cfg);
    expect(block).toContain("<env>");
    expect(block).toContain("Working directory:");
    expect(block).toContain("Platform:");
  });
});

describe("quota helpers", () => {
  test("retry-after seconds are a duration", () => {
    expect(retryAfterToMs("3600", 1_000_000)).toBe(3_600_000);
    expect(retryAfterToMs("0", 1_000_000)).toBe(0);
  });

  test("missing retry-after points at UTC midnight", () => {
    const now = Date.UTC(2026, 11, 10, 22, 0, 0);
    expect(retryAfterToMs(null, now)).toBe(nextUtcMidnight(now) - now);
  });

  test("IPv6 is keyed by /64", () => {
    const a = normalizeEgressIp("2001:db8:1234:5678:aaaa:bbbb:cccc:dddd");
    const b = normalizeEgressIp("2001:db8:1234:5678:1111:2222:3333:4444");
    expect(a.key).toBe(b.key);
    expect(a.key).toBe("v6:2001:0db8:1234:5678::/64");
  });

  test("compressed IPv6 expands before /64", () => {
    expect(normalizeEgressIp("2001:db8::1").key).toBe("v6:2001:0db8:0000:0000::/64");
    expect(normalizeEgressIp("2001:db8:1:2::1").key).toBe("v6:2001:0db8:0001:0002::/64");
    expect(normalizeEgressIp("::1").key).toBe("v6:0000:0000:0000:0000::/64");
  });

  test("IPv4 is keyed directly", () => {
    expect(normalizeEgressIp("203.0.113.5").key).toBe("v4:203.0.113.5");
  });
});
