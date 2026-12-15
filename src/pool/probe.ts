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

function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timer, signal]) : timer;
}

function parseTrace(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return out;
}

async function fetchTrace(
  route: ProxyConfig | null,
  userAgent: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch("https://cloudflare.com/cdn-cgi/trace", {
    proxy: proxyOption(route),
    headers: {
      accept: "text/plain",
      "user-agent": userAgent,
    },
    signal: combinedSignal(timeoutMs, signal),
  } as any);
}

async function fetchIpify(
  route: ProxyConfig | null,
  userAgent: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch("https://api.ipify.org?format=json", {
    proxy: proxyOption(route),
    headers: { accept: "application/json", "user-agent": userAgent },
    signal: combinedSignal(timeoutMs, signal),
  } as any);
}

async function checkUpstream(
  route: ProxyConfig | null,
  cfg: Config,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const res = await fetch(cfg.upstreamModelsUrl, {
      proxy: proxyOption(route),
      headers: {
        accept: "application/json",
        authorization: `Bearer ${cfg.upstreamApiKey || "public"}`,
        "user-agent": cfg.userAgent,
        "x-opencode-client": "cli",
      },
      signal: combinedSignal(timeoutMs, signal),
    } as any);
    await res.body?.cancel?.().catch(() => {});
    return res.status < 500;
  } catch {
    return false;
  }
}

export async function probeEgress(
  route: ProxyConfig | null,
  cfg: Config,
  timeoutMs = cfg.probeTimeoutMs,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const started = Date.now();
  let ip: string | null = null;
  let country: string | null = null;

  try {
    const res = await fetchTrace(route, cfg.userAgent, timeoutMs, signal);
    if (res.ok) {
      const trace = parseTrace(await res.text());
      ip = trace.ip ?? null;
      country = trace.loc ?? null;
    } else {
      await res.body?.cancel?.().catch(() => {});
    }
  } catch {
    // fall through to ipify
  }

  if (!ip && !signal?.aborted) {
    try {
      const res = await fetchIpify(route, cfg.userAgent, timeoutMs, signal);
      if (res.ok) {
        const body = (await res.json()) as { ip?: string };
        ip = body.ip ?? null;
      } else {
        await res.body?.cancel?.().catch(() => {});
      }
    } catch {
      // ignored
    }
  }

  const upstreamOk = ip && !signal?.aborted ? await checkUpstream(route, cfg, timeoutMs, signal) : false;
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
