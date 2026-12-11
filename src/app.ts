import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import type { Config } from "./config.ts";
import { loadConfig, maskedProxy } from "./config.ts";
import { Logger, maskSecret } from "./util/log.ts";
import { Store } from "./store.ts";
import { EgressPool } from "./pool/pool.ts";
import { ModelRegistry } from "./models.ts";
import { UpstreamRunner } from "./upstream/runner.ts";
import type { AppContext } from "./context.ts";
import { requestId } from "./context.ts";
import { GatewayError, errorResponse, toGatewayError, unauthorized } from "./util/errors.ts";
import { handleResponses, handleGetResponse, handleDeleteResponse, handleCancelResponse, handleInputItems, handleInputTokens } from "./routes/responses.ts";
import { handleMessages, handleCountTokens } from "./routes/messages.ts";
import { renderAdminConsoleHtml } from "./admin-ui.ts";

function timingSafeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return nodeTimingSafeEqual(left, right);
}

function decodeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new GatewayError({
      status: 400,
      type: "invalid_request_error",
      message: "Invalid URL encoding",
      code: "invalid_url",
    });
  }
}

function readJson(req: Request, cfg: Config): Promise<Record<string, any>> {
  return (async () => {
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > cfg.maxBodyBytes) {
      throw new GatewayError({
        status: 413,
        type: "invalid_request_error",
        message: "Request body is too large",
        code: "body_too_large",
      });
    }
    const buffer = await req.arrayBuffer();
    if (buffer.byteLength > cfg.maxBodyBytes) {
      throw new GatewayError({
        status: 413,
        type: "invalid_request_error",
        message: "Request body is too large",
        code: "body_too_large",
      });
    }
    if (buffer.byteLength === 0) return {};
    try {
      const parsed = JSON.parse(new TextDecoder().decode(buffer));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("body must be a JSON object");
      }
      return parsed as Record<string, any>;
    } catch (err) {
      throw new GatewayError({
        status: 400,
        type: "invalid_request_error",
        message: `Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`,
        code: "invalid_json",
      });
    }
  })();
}

export class App {
  readonly ctx: AppContext;
  private cleanupTimer: ReturnType<typeof setInterval>;

  constructor(readonly cfg: Config = loadConfig()) {
    const log = new Logger(cfg.logLevel);
    const store = new Store(cfg.dbPath);
    const interrupted = store.markInterruptedResponses();
    if (interrupted > 0) {
      log.warn("marked interrupted background responses as failed", { count: interrupted });
    }
    const pool = new EgressPool(cfg, store, log.child({ component: "pool" }));
    const registry = new ModelRegistry(cfg, log.child({ component: "models" }));
    const runner = new UpstreamRunner(cfg, pool, log.child({ component: "upstream" }));
    this.ctx = {
      cfg,
      store,
      pool,
      registry,
      runner,
      log,
      background: new Map(),
      startedAt: Date.now(),
    };
    pool.start();
    registry.start();
    this.cleanupTimer = setInterval(() => {
      try {
        store.cleanupResponses();
      } catch (err) {
        log.warn("response cleanup failed", { error: String(err) });
      }
    }, 10 * 60_000);
    this.cleanupTimer.unref?.();
    log.info("gateway initialised", {
      host: cfg.host,
      port: cfg.port,
      upstream: cfg.upstreamBaseUrl,
      egressMode: cfg.egressMode,
      proxies: cfg.proxies.length,
      direct: cfg.allowDirect,
      defaultModel: cfg.defaultModel,
    });
  }

  close(): void {
    clearInterval(this.cleanupTimer);
    this.ctx.pool.stop();
    this.ctx.store.close();
  }

  private authenticate(req: Request): void {
    const { cfg } = this.ctx;
    const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const key = req.headers.get("x-api-key") ?? bearer;
    if (cfg.apiKeys.length === 0) {
      const loopback = ["127.0.0.1", "::1", "localhost"].includes(cfg.host);
      if (!cfg.allowNoAuth || !loopback) {
        throw unauthorized("No API keys are configured; set API_KEYS or bind to loopback with ALLOW_NO_AUTH=1");
      }
      return;
    }
    if (!cfg.apiKeys.some((candidate) => timingSafeEqual(candidate, key))) {
      throw unauthorized();
    }
  }

  private authenticateAdmin(req: Request): void {
    const token = this.ctx.cfg.adminToken;
    if (!token) throw unauthorized("Admin API is disabled; set ADMIN_TOKEN");
    const supplied =
      req.headers.get("x-admin-token") ??
      req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
      "";
    if (!timingSafeEqual(token, supplied)) throw unauthorized("Invalid admin token");
  }

  private corsHeaders(req: Request): Record<string, string> {
    const cfg = this.ctx.cfg;
    const origin = req.headers.get("origin") ?? "";
    const allow =
      cfg.corsOrigin === "*" ? "*" : cfg.corsOrigin.split(",").map((s) => s.trim()).includes(origin) ? origin : "";
    if (!allow) return {};
    return {
      "access-control-allow-origin": allow,
      "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
      "access-control-allow-headers":
        "authorization,content-type,x-api-key,anthropic-version,anthropic-beta,x-gateway-session,x-session-id,x-opencode-session,x-admin-token",
      "access-control-expose-headers":
        "x-request-id,request-id,x-upstream-model,x-egress-route,x-egress-ip,x-gateway-attempts,retry-after",
      "access-control-max-age": "86400",
      ...(allow === "*" ? {} : { vary: "Origin" }),
    };
  }

  private withCors(req: Request, res: Response): Response {
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(this.corsHeaders(req))) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }

  private dialect(req: Request): "openai" | "anthropic" {
    if (new URL(req.url).pathname.startsWith("/v1/messages")) return "anthropic";
    return req.headers.get("anthropic-version") ? "anthropic" : "openai";
  }

  async fetch(req: Request, remoteIp?: string): Promise<Response> {
    const rid = requestId();
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "OPTIONS") {
      return this.withCors(req, new Response(null, { status: 204 }));
    }

    try {
      if (path === "/" && req.method === "GET") {
        return this.withCors(
          req,
          Response.json({
            name: "opencode-gateway",
            version: "0.1.0",
            endpoints: ["/v1/responses", "/v1/messages", "/v1/models", "/health", "/ready", "/admin", "/console"],
          }),
        );
      }

      if ((path === "/admin" || path === "/admin/" || path === "/console" || path === "/console/") && req.method === "GET") {
        return new Response(renderAdminConsoleHtml(), {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }

      if (path === "/health" && req.method === "GET") {
        return this.withCors(
          req,
          Response.json({
            status: "ok",
            uptimeMs: Date.now() - this.ctx.startedAt,
            routes: this.ctx.pool.routeCount,
            models: this.ctx.registry.size,
          }),
        );
      }

      if (path === "/ready" && req.method === "GET") {
        const ready = this.ctx.pool.isReady;
        return this.withCors(
          req,
          Response.json(
            { ready, routes: this.ctx.pool.routeCount, models: this.ctx.registry.size },
            { status: ready ? 200 : 503 },
          ),
        );
      }

      if (path === "/metrics" && req.method === "GET") {
        const stats = this.ctx.pool.stats() as any;
        const lines = [
          "# HELP opencode_gateway_routes Configured egress routes",
          "# TYPE opencode_gateway_routes gauge",
          `opencode_gateway_routes ${this.ctx.pool.routeCount}`,
          "# HELP opencode_gateway_models Free models in the catalog",
          "# TYPE opencode_gateway_models gauge",
          `opencode_gateway_models ${this.ctx.registry.size}`,
        ];
        for (const route of stats.routes ?? []) {
          const labels = `route="${route.id}",country="${route.country ?? ""}"`;
          lines.push(`opencode_gateway_route_requests_today{${labels}} ${route.requestsToday}`);
          lines.push(`opencode_gateway_route_remaining{${labels}} ${route.remainingToday}`);
          lines.push(`opencode_gateway_route_active{${labels}} ${route.active}`);
        }
        return this.withCors(req, new Response(lines.join("\n") + "\n", { headers: { "content-type": "text/plain; version=0.0.4" } }));
      }

      if (path.startsWith("/admin/")) {
        this.authenticateAdmin(req);
        if (path === "/admin/state" && req.method === "GET") {
          const cfg = this.ctx.cfg;
          return this.withCors(
            req,
            Response.json({
              config: {
                upstreamBaseUrl: cfg.upstreamBaseUrl,
                defaultModel: cfg.defaultModel,
                egressMode: cfg.egressMode,
                allowDirect: cfg.allowDirect,
                dailyRequestCap: cfg.dailyRequestCap,
                maxConcurrentPerRoute: cfg.maxConcurrentPerRoute,
                maxSessionsPerRoute: cfg.maxSessionsPerRoute,
                isolationMode: cfg.isolationMode,
                acquireWaitMs: cfg.acquireWaitMs,
                sessionIdleEvictMs: cfg.sessionIdleEvictMs,
                routeRpm: cfg.routeRpm,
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
              pool: this.ctx.pool.stats(),
              usage: this.ctx.store.stats(),
              models: this.ctx.registry.all().map((m) => ({
                id: m.id,
                name: m.name,
                context: m.context,
                output: m.output,
                tools: m.tools,
                vision: m.vision,
                reasoning: m.reasoning,
              })),
            }),
          );
        }
        if (path === "/admin/reload" && req.method === "POST") {
          const next = loadConfig();
          this.ctx.pool.reload(next.proxies, next.egressMode, next.allowDirect);
          void this.ctx.registry.refresh();
          return this.withCors(req, Response.json({ reloaded: true, proxies: next.proxies.length }));
        }
        if (path === "/admin/probe" && req.method === "POST") {
          await this.ctx.pool.probeAll();
          return this.withCors(req, Response.json({ probed: true, pool: this.ctx.pool.stats() }));
        }
        if (path === "/admin/quotas" && req.method === "GET") {
          return this.withCors(req, Response.json({ pool: this.ctx.pool.stats(), usage: this.ctx.store.stats() }));
        }
        if (path === "/admin/logs" && req.method === "GET") {
          const limit = Number(url.searchParams.get("limit") ?? 40);
          return this.withCors(req, Response.json({ logs: this.ctx.store.recentRequests(Number.isFinite(limit) ? limit : 40) }));
        }
        throw new GatewayError({ status: 404, message: "Admin endpoint not found", code: "not_found" });
      }

      if (!path.startsWith("/v1/")) {
        throw new GatewayError({ status: 404, message: "Not found", code: "not_found" });
      }

      this.authenticate(req);

      if (path === "/v1/models" && req.method === "GET") {
        const anthropic = !!req.headers.get("anthropic-version");
        return this.withCors(
          req,
          Response.json(anthropic ? this.ctx.registry.anthropicList() : this.ctx.registry.openAIList()),
        );
      }

      if (path.startsWith("/v1/models/") && req.method === "GET") {
        const id = decodeId(path.slice("/v1/models/".length));
        const model = this.ctx.registry.get(id);
        if (!model) {
          throw new GatewayError({ status: 404, message: `Model '${id}' not found`, code: "model_not_found" });
        }
        if (req.headers.get("anthropic-version")) {
          return this.withCors(
            req,
            Response.json({
              id: model.id,
              type: "model",
              display_name: model.name,
              created_at: new Date().toISOString(),
            }),
          );
        }
        return this.withCors(
          req,
          Response.json({
            id: model.id,
            object: "model",
            created: 0,
            owned_by: "opencode",
            name: model.name,
            limit: { context: model.context, output: model.output },
          }),
        );
      }

      if (path === "/v1/responses" && req.method === "POST") {
        const body = await readJson(req, this.ctx.cfg);
        return this.withCors(req, await handleResponses(req, this.ctx, body));
      }

      if (path === "/v1/responses/input_tokens" && req.method === "POST") {
        const body = await readJson(req, this.ctx.cfg);
        return this.withCors(req, await handleInputTokens(req, this.ctx, body));
      }

      const responseMatch = /^\/v1\/responses\/([^/]+)(?:\/(input_items|cancel))?$/.exec(path);
      if (responseMatch) {
        const id = decodeId(responseMatch[1]!);
        const action = responseMatch[2];
        if (action === "input_items" && req.method === "GET") {
          return this.withCors(req, await handleInputItems(id, this.ctx));
        }
        if (action === "cancel" && req.method === "POST") {
          return this.withCors(req, await handleCancelResponse(id, this.ctx));
        }
        if (!action && req.method === "GET") {
          return this.withCors(req, await handleGetResponse(id, this.ctx));
        }
        if (!action && req.method === "DELETE") {
          return this.withCors(req, await handleDeleteResponse(id, this.ctx));
        }
      }

      if (path === "/v1/messages" && req.method === "POST") {
        const body = await readJson(req, this.ctx.cfg);
        return this.withCors(req, await handleMessages(req, this.ctx, body));
      }

      if (path === "/v1/messages/count_tokens" && req.method === "POST") {
        const body = await readJson(req, this.ctx.cfg);
        return this.withCors(req, await handleCountTokens(req, this.ctx, body));
      }

      if (path.startsWith("/v1/messages/batches")) {
        throw new GatewayError({
          status: 501,
          type: "unsupported_error",
          message: "The Batches API is not implemented; the free upstream has no batch lane",
          code: "unsupported_feature",
        });
      }

      throw new GatewayError({ status: 404, message: "Not found", code: "not_found" });
    } catch (err) {
      const e = toGatewayError(err);
      if (e.status >= 500) {
        this.ctx.log.error("request failed", {
          requestId: rid,
          path,
          status: e.status,
          error: e.message,
          remoteIp,
        });
      }
      const res = errorResponse(e, this.dialect(req), rid);
      return this.withCors(req, res);
    }
  }
}

export function createApp(cfg?: Config): App {
  return new App(cfg);
}
