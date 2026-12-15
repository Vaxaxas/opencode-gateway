import type { Config } from "../config.ts";
import { maskedProxy, mergeReloadableConfig } from "../config.ts";
import type { AppContext } from "../context.ts";
import { GatewayError } from "../util/errors.ts";
import { maskSecret } from "../util/log.ts";

function promLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export function handleMetrics(ctx: AppContext): Response {
  const stats = ctx.pool.stats() as any;
  const lines = [
    "# HELP opencode_gateway_routes Configured egress routes",
    "# TYPE opencode_gateway_routes gauge",
    `opencode_gateway_routes ${ctx.pool.routeCount}`,
    "# HELP opencode_gateway_models Free models in the catalog",
    "# TYPE opencode_gateway_models gauge",
    `opencode_gateway_models ${ctx.registry.size}`,
    "# HELP opencode_gateway_storage_write_failures Degraded SQLite write failures due to disk full or I/O errors",
    "# TYPE opencode_gateway_storage_write_failures counter",
    `opencode_gateway_storage_write_failures ${ctx.store.storageWriteFailures}`,
  ];
  for (const route of stats.routes ?? []) {
    const labels = `route="${promLabel(String(route.id))}",country="${promLabel(String(route.country ?? ""))}"`;
    lines.push(`opencode_gateway_route_requests_today{${labels}} ${route.requestsToday}`);
    lines.push(`opencode_gateway_route_blocked{${labels}} ${route.blockedUntil ? 1 : 0}`);
    lines.push(`opencode_gateway_route_active{${labels}} ${route.active}`);
  }
  return new Response(lines.join("\n") + "\n", {
    headers: { "content-type": "text/plain; version=0.0.4" },
  });
}

export async function handleAdmin(req: Request, url: URL, ctx: AppContext): Promise<Response> {
  const path = url.pathname;
  if (path === "/admin/state" && req.method === "GET") {
    const cfg = ctx.cfg;
    return Response.json({
      config: {
        upstreamBaseUrl: cfg.upstreamBaseUrl,
        defaultModel: cfg.defaultModel,
        egressMode: cfg.egressMode,
        allowDirect: cfg.allowDirect,
        maxConcurrentPerRoute: cfg.maxConcurrentPerRoute,
        maxSessionsPerRoute: cfg.maxSessionsPerRoute,
        isolationMode: cfg.isolationMode,
        acquireWaitMs: cfg.acquireWaitMs,
        sessionIdleEvictMs: cfg.sessionIdleEvictMs,
        routeRpm: cfg.routeRpm,
        opencodeWorkdir: cfg.opencodeWorkdir,
        opencodePlatform: cfg.opencodePlatform,
        injectEnvBlock: cfg.injectEnvBlock,
        injectCoreTools: cfg.injectCoreTools,
        aliasClaudeTools: cfg.aliasClaudeTools,
        apiKeys: cfg.apiKeys.map(maskSecret),
        adminToken: cfg.adminToken ? "***" : null,
        proxies: cfg.proxies.map((p) => ({
          id: p.id,
          label: p.label,
          url: maskedProxy(p.url),
          country: p.country,
          tier: p.tier ?? 1,
        })),
      },
      pool: ctx.pool.stats(),
      usage: ctx.store.stats(),
      models: ctx.registry.all().map((m) => ({
        id: m.id,
        name: m.name,
        context: m.context,
        output: m.output,
        tools: m.tools,
        vision: m.vision,
        reasoning: m.reasoning,
      })),
    });
  }
  if (path === "/admin/reload" && req.method === "POST") {
    let parsed: Config;
    try {
      parsed = ctx.reloader.reload();
    } catch (err) {
      throw new GatewayError({
        status: 400,
        type: "invalid_request_error",
        message: err instanceof Error ? err.message : String(err),
        code: "invalid_config",
      });
    }
    const next = mergeReloadableConfig(ctx.cfg, parsed);
    ctx.cfg = next;
    ctx.pool.setConfig(next);
    ctx.pool.reload(next.proxies, next.egressMode, next.allowDirect);
    ctx.registry.setConfig(next);
    ctx.runner.setConfig(next);
    await ctx.registry.refresh();
    return Response.json({ reloaded: true, proxies: next.proxies.length });
  }
  if (path === "/admin/probe" && req.method === "POST") {
    await ctx.pool.probeAll();
    return Response.json({ probed: true, pool: ctx.pool.stats() });
  }
  if (path === "/admin/quotas" && req.method === "GET") {
    return Response.json({ pool: ctx.pool.stats(), usage: ctx.store.stats() });
  }
  if (path === "/admin/logs" && req.method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? 40);
    return Response.json({ logs: ctx.store.recentRequests(Number.isFinite(limit) ? limit : 40) });
  }
  throw new GatewayError({ status: 404, message: "Admin endpoint not found", code: "not_found" });
}
