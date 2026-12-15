import { createHash, timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import type { Config } from "./config.ts";
import { ConfigReloader } from "./config.ts";
import { Logger } from "./util/log.ts";
import { Store } from "./store.ts";
import { EgressPool } from "./pool/pool.ts";
import { ModelRegistry } from "./models.ts";
import { UpstreamRunner } from "./upstream/runner.ts";
import type { AppContext } from "./context.ts";
import { requestId, trackInflight } from "./context.ts";
import { GatewayError, errorResponse, toGatewayError, unauthorized } from "./util/errors.ts";
import {
  handleCancelResponse,
  handleDeleteResponse,
  handleGetResponse,
  handleInputItems,
  handleInputTokens,
  handleResponses,
} from "./routes/responses.ts";
import { handleCountTokens, handleMessages } from "./routes/messages.ts";
import { handleAdmin, handleMetrics } from "./routes/admin.ts";
import { extractApiKey } from "./routes/shared.ts";
import { renderAdminConsoleHtml } from "./admin-ui.ts";

function timingSafeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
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

async function readJson(req: Request, cfg: Config): Promise<Record<string, any>> {
  const rawLen = req.headers.get("content-length");
  if (rawLen !== null) {
    const declared = Number(rawLen);
    if (Number.isFinite(declared) && declared > cfg.maxBodyBytes) {
      throw new GatewayError({
        status: 413,
        type: "invalid_request_error",
        message: "Request body is too large",
        code: "body_too_large",
      });
    }
  }

  let bytes: Uint8Array;
  if (!req.body) {
    const buffer = await req.arrayBuffer();
    if (buffer.byteLength > cfg.maxBodyBytes) {
      throw new GatewayError({
        status: 413,
        type: "invalid_request_error",
        message: "Request body is too large",
        code: "body_too_large",
      });
    }
    bytes = new Uint8Array(buffer);
  } else {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > cfg.maxBodyBytes) {
          void reader.cancel().catch(() => {});
          throw new GatewayError({
            status: 413,
            type: "invalid_request_error",
            message: "Request body is too large",
            code: "body_too_large",
          });
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (total === 0) return {};
    if (chunks.length === 1) {
      bytes = chunks[0]!;
    } else {
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
  }

  if (bytes.byteLength === 0) return {};
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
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
}

export class App {
  readonly ctx: AppContext;
  private cleanupTimer: ReturnType<typeof setInterval>;
  private shutdownPromise: Promise<void> | null = null;

  constructor(cfg?: Config, reloader: ConfigReloader = new ConfigReloader()) {
    const initialCfg = cfg ?? reloader.loadStartup();
    const log = new Logger(initialCfg.logLevel);
    const store = new Store(initialCfg.dbPath, (op, err) => {
      log.warn("sqlite write degraded due to storage full/io error", {
        component: "store",
        op,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    const interrupted = store.markInterruptedResponses();
    if (interrupted > 0) {
      log.warn("marked interrupted background responses as failed", { count: interrupted });
    }
    const pool = new EgressPool(initialCfg, store, log.child({ component: "pool" }));
    const registry = new ModelRegistry(
      initialCfg,
      log.child({ component: "models" }),
      () => pool.preferredProxyUrls(),
    );
    const runner = new UpstreamRunner(initialCfg, pool, log.child({ component: "upstream" }));
    this.ctx = {
      cfg: initialCfg,
      reloader,
      store,
      pool,
      registry,
      runner,
      log,
      background: new Map(),
      inflight: new Set(),
      shutdownCtrl: new AbortController(),
      startedAt: Date.now(),
    };
    pool.start();
    registry.start();
    this.cleanupTimer = setInterval(() => {
      try {
        store.cleanup({ conversationTtlMs: this.ctx.cfg.responseTtlMs });
      } catch (err) {
        log.warn("store cleanup failed", { error: String(err) });
      }
    }, 10 * 60_000);
    this.cleanupTimer.unref?.();
    log.info("gateway initialised", {
      host: initialCfg.host,
      port: initialCfg.port,
      upstream: initialCfg.upstreamBaseUrl,
      egressMode: initialCfg.egressMode,
      proxies: initialCfg.proxies.length,
      direct: initialCfg.allowDirect,
      defaultModel: initialCfg.defaultModel,
    });
  }

  get cfg(): Config {
    return this.ctx.cfg;
  }

  close(): void {
    clearInterval(this.cleanupTimer);
    this.ctx.shutdownCtrl.abort(new Error("gateway closing"));
    for (const ctrl of this.ctx.background.values()) {
      ctrl.abort();
    }
    this.ctx.background.clear();
    this.ctx.registry.stop();
    this.ctx.pool.stop();
    this.ctx.store.close();
  }

  shutdown(timeoutMs = 5000): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = (async () => {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      clearInterval(this.cleanupTimer);
      this.ctx.shutdownCtrl.abort(new Error("gateway shutting down"));
      for (const ctrl of this.ctx.background.values()) {
        ctrl.abort();
      }
      this.ctx.background.clear();
      this.ctx.registry.stop();
      this.ctx.pool.stop();

      const remaining = Math.max(0, deadline - Date.now());
      const pending: Array<Promise<unknown>> = [...this.ctx.inflight];
      if (remaining > 0) {
        pending.push(this.ctx.pool.drain(remaining));
      }

      if (pending.length > 0 && remaining > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remaining);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      this.ctx.store.close();
    })();
    return this.shutdownPromise;
  }

  private authenticate(req: Request): void {
    const { cfg } = this.ctx;
    const key = extractApiKey(req, true);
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
      req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ??
      "";
    if (!timingSafeEqual(token, supplied)) throw unauthorized("Invalid admin token");
  }

  private corsHeaders(req: Request, path = new URL(req.url).pathname): Record<string, string> {
    const cfg = this.ctx.cfg;
    if (!cfg.corsOrigin) return {};
    const isAdminPath =
      path === "/admin" || path === "/console" || path.startsWith("/admin/") || path.startsWith("/console/");
    const disallowWildcard =
      isAdminPath ||
      path === "/metrics" ||
      (path.startsWith("/v1/") && cfg.apiKeys.length === 0 && cfg.allowNoAuth);
    const origin = req.headers.get("origin") ?? "";
    let allow = "";
    if (cfg.corsOrigin === "*") {
      allow = disallowWildcard ? "" : "*";
    } else {
      const allowed = cfg.corsOrigin.split(",").map((s) => s.trim()).filter(Boolean);
      if (origin && allowed.includes(origin)) allow = origin;
    }
    if (!allow) return {};
    return {
      "access-control-allow-origin": allow,
      "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
      "access-control-allow-headers":
        "authorization,content-type,x-api-key,anthropic-version,anthropic-beta,x-gateway-session,x-session-id,x-opencode-session,x-gateway-platform,x-gateway-workdir,x-stainless-os,x-admin-token",
      "access-control-expose-headers":
        "x-request-id,request-id,x-upstream-model,x-egress-route,x-egress-ip,x-gateway-attempts,retry-after",
      "access-control-max-age": "86400",
      ...(allow === "*" ? {} : { vary: "Origin" }),
    };
  }

  private withCors(req: Request, res: Response, path?: string): Response {
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(this.corsHeaders(req, path))) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }

  private dialect(req: Request, path = new URL(req.url).pathname): "openai" | "anthropic" {
    if (path.startsWith("/v1/messages")) return "anthropic";
    return req.headers.get("anthropic-version") ? "anthropic" : "openai";
  }

  fetch(req: Request, remoteIp?: string): Promise<Response> {
    return trackInflight(this.ctx, this.handleFetch(req, remoteIp));
  }

  private async handleFetch(req: Request, remoteIp?: string): Promise<Response> {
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
        return this.withCors(req, handleMetrics(this.ctx));
      }

      if (path.startsWith("/admin/")) {
        this.authenticateAdmin(req);
        return this.withCors(req, await handleAdmin(req, url, this.ctx));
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
          return this.withCors(req, Response.json(this.ctx.registry.anthropicModel(model)), path);
        }
        return this.withCors(req, Response.json(this.ctx.registry.openAIModel(model)), path);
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
          return this.withCors(req, await handleInputItems(req, id, this.ctx));
        }
        if (action === "cancel" && req.method === "POST") {
          return this.withCors(req, await handleCancelResponse(req, id, this.ctx));
        }
        if (!action && req.method === "GET") {
          return this.withCors(req, await handleGetResponse(req, id, this.ctx));
        }
        if (!action && req.method === "DELETE") {
          return this.withCors(req, await handleDeleteResponse(req, id, this.ctx));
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
      const res = errorResponse(e, this.dialect(req, path), rid);
      return this.withCors(req, res, path);
    }
  }
}

export function createApp(cfg?: Config, reloader?: ConfigReloader): App {
  return new App(cfg, reloader);
}
