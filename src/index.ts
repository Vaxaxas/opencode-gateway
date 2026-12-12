import { createApp } from "./app.ts";
import { ConfigReloader } from "./config.ts";

const reloader = new ConfigReloader();
const cfg = reloader.loadStartup();
const app = createApp(cfg, reloader);

let server: {
  requestIP(req: Request): { address: string } | null;
  stop(closeActiveConnections?: boolean): Promise<void> | void;
};
server = Bun.serve({
  hostname: cfg.host,
  port: cfg.port,
  idleTimeout: 255,
  maxRequestBodySize: cfg.maxBodyBytes,
  fetch(req): Response | Promise<Response> {
    const ip = server.requestIP(req)?.address;
    return app.fetch(req, ip);
  },
  error(err) {
    app.ctx.log.error("unhandled server error", { error: err instanceof Error ? err.message : String(err) });
    return Response.json(
      { error: { message: "Internal server error", type: "api_error", code: "internal_error" } },
      { status: 500 },
    );
  },
});

app.ctx.log.info("listening", {
  url: `http://${cfg.host}:${cfg.port}`,
  responses: `http://${cfg.host}:${cfg.port}/v1/responses`,
  messages: `http://${cfg.host}:${cfg.port}/v1/messages`,
  models: `http://${cfg.host}:${cfg.port}/v1/models`,
  admin: cfg.adminToken ? `http://${cfg.host}:${cfg.port}/admin` : null,
});

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.ctx.log.info("shutting down", { signal });
  const budgetMs = 5000;
  const deadline = Date.now() + budgetMs;
  app.ctx.shutdownCtrl.abort(new Error(`received ${signal}`));
  const drainTimer = setTimeout(() => {
    void server.stop(true);
  }, budgetMs);
  drainTimer.unref?.();
  await server.stop(false);
  clearTimeout(drainTimer);
  const remainingMs = Math.max(0, deadline - Date.now());
  await app.shutdown(remainingMs);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
