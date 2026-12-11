import { loadConfig, maskedProxy } from "../src/config.ts";
import { probeEgress } from "../src/pool/probe.ts";

const cfg = loadConfig();
const concurrency = Math.max(1, Number(process.env.PROBE_CONCURRENCY ?? 4));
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
    const result = await probeEgress(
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
