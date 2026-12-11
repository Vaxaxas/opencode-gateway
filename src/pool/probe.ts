import type { Config, ProxyConfig } from "../config.ts";
import { normalizeEgressIp } from "../util/text.ts";

export interface ProbeResult {
  ok: boolean;
  ip: string | null;
  egressKey: string | null;
  country: string | null;
  latencyMs: number;
  upstreamOk: boolean;
  error: string | null;
}

function proxyOption(route: ProxyConfig | null): any {
  if (!route) return false;
  return { url: route.url, respectNoProxy: false };
}

function parseTrace(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return out;
}

async function fetchTrace(route: ProxyConfig | null, timeoutMs: number): Promise<Response> {
  return fetch("https://cloudflare.com/cdn-cgi/trace", {
    proxy: proxyOption(route),
    headers: {
      accept: "text/plain",
      "user-agent": "opencode/latest/2.4.3/cli",
    },
    signal: AbortSignal.timeout(timeoutMs),
  } as any);
}

async function fetchIpify(route: ProxyConfig | null, timeoutMs: number): Promise<Response> {
  return fetch("https://api.ipify.org?format=json", {
    proxy: proxyOption(route),
    headers: { accept: "application/json", "user-agent": "opencode/latest/2.4.3/cli" },
    signal: AbortSignal.timeout(timeoutMs),
  } as any);
}

async function checkUpstream(route: ProxyConfig | null, cfg: Config, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch(cfg.upstreamModelsUrl, {
      proxy: proxyOption(route),
      headers: {
        accept: "application/json",
        authorization: `Bearer ${cfg.upstreamApiKey || "public"}`,
        "user-agent": cfg.userAgent,
        "x-opencode-client": "cli",
      },
      signal: AbortSignal.timeout(timeoutMs),
    } as any);
    return res.status < 500;
  } catch {
    return false;
  }
}

export async function probeEgress(
  route: ProxyConfig | null,
  cfg: Config,
  timeoutMs = cfg.probeTimeoutMs,
): Promise<ProbeResult> {
  const started = Date.now();
  let ip: string | null = null;
  let country: string | null = null;

  try {
    const res = await fetchTrace(route, timeoutMs);
    if (res.ok) {
      const trace = parseTrace(await res.text());
      ip = trace.ip ?? null;
      country = trace.loc ?? null;
    }
  } catch {
    // fall through to ipify
  }

  if (!ip) {
    try {
      const res = await fetchIpify(route, timeoutMs);
      if (res.ok) {
        const body = (await res.json()) as { ip?: string };
        ip = body.ip ?? null;
      }
    } catch {
      // ignored
    }
  }

  const upstreamOk = ip ? await checkUpstream(route, cfg, timeoutMs) : false;
  const latencyMs = Date.now() - started;
  let error: string | null = null;
  if (!ip) error = "egress probe failed";
  else if (!upstreamOk) error = "upstream unreachable through egress";

  const norm = ip ? normalizeEgressIp(ip) : null;
  return {
    ok: !!ip && upstreamOk,
    ip,
    egressKey: norm?.key ?? null,
    country,
    latencyMs,
    upstreamOk,
    error,
  };
}
