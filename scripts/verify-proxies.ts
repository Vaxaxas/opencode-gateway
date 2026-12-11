import { loadConfig, maskedProxy, type Config, type ProxyConfig } from "../src/config.ts";
import { probeEgress, type ProbeResult } from "../src/pool/probe.ts";

/** Parse PROBE_CONCURRENCY safely, falling back to 4 for invalid values. */
export function parseConcurrency(raw: string | undefined, fallback = 4): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

/** Run probeEgress bounded by a hard Promise.race deadline in case Bun proxy fetch stalls. */
export async function probeWithDeadline(
  route: ProxyConfig | null,
  cfg: Config,
  deadlineMs = Math.max(5_000, cfg.probeTimeoutMs * 3 + 2_000),
  probeFn: (r: ProxyConfig | null, c: Config) => Promise<ProbeResult> = probeEgress,
): Promise<ProbeResult> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ProbeResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({
        ok: false,
        ip: null,
        egressKey: null,
        country: null,
        latencyMs: Date.now() - started,
        upstreamOk: false,
        error: "probe hard timeout",
      });
    }, deadlineMs);
  });
  try {
    const probe = probeFn(route, cfg);
    probe.catch(() => {});
    return await Promise.race([probe, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const concurrency = parseConcurrency(process.env.PROBE_CONCURRENCY, 4);
  const proxies = cfg.proxies;

  if (proxies.length === 0) {
    console.error("No proxies configured. Set PROXIES or create proxies.txt.");
    process.exit(2);
  }

  console.log(`probing ${proxies.length} proxies with concurrency ${concurrency}...`);
  const results: Array<Record<string, unknown>> = [];
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < proxies.length) {
      const proxy = proxies[cursor++]!;
      const result = await probeWithDeadline(
        { id: proxy.id, url: proxy.url, label: proxy.label, country: proxy.country },
        cfg,
      );
      results.push({
        id: proxy.id,
        proxy: maskedProxy(proxy.url),
        ok: result.ok,
        ip: result.ip,
        egressKey: result.egressKey,
        country: result.country,
        latencyMs: result.latencyMs,
        upstreamOk: result.upstreamOk,
        error: result.error,
      });
      console.log(
        `${result.ok ? "OK  " : "FAIL"} ${proxy.label.padEnd(18)} ${(result.ip ?? "-").padEnd(40)} ${
          result.country ?? "--"
        } ${String(result.latencyMs).padStart(6)}ms ${result.error ?? ""}`,
      );
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, proxies.length) }, () => worker()));

  const byEgress = new Map<string, string[]>();
  for (const r of results) {
    if (!r.egressKey) continue;
    const key = String(r.egressKey);
    byEgress.set(key, [...(byEgress.get(key) ?? []), String(r.id)]);
  }
  const shared = [...byEgress.entries()].filter(([, ids]) => ids.length > 1);
  if (shared.length > 0) {
    console.log("\nWARNING: these routes share one egress IP (quota and isolation are shared):");
    for (const [key, ids] of shared) console.log(`  ${key}: ${ids.join(", ")}`);
  }

  const ok = results.filter((r) => r.ok).length;
  console.log(`\n${ok}/${results.length} usable.`);
  process.exit(ok > 0 ? 0 : 1);
}

if (import.meta.main) {
  await main();
}
