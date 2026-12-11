import type { Config } from "./config.ts";
import type { ModelRegistry } from "./models.ts";
import type { EgressPool } from "./pool/pool.ts";
import type { Store } from "./store.ts";
import type { UpstreamRunner } from "./upstream/runner.ts";
import type { Logger } from "./util/log.ts";

export interface AppContext {
  cfg: Config;
  store: Store;
  pool: EgressPool;
  registry: ModelRegistry;
  runner: UpstreamRunner;
  log: Logger;
  background: Map<string, AbortController>;
  inflight: Set<Promise<unknown>>;
  startedAt: number;
}

export function trackInflight<T>(ctx: AppContext, promise: Promise<T>): Promise<T> {
  ctx.inflight.add(promise);
  const remove = () => {
    ctx.inflight.delete(promise);
  };
  promise.then(remove, remove);
  return promise;
}

export function requestId(): string {
  return `req_${crypto.randomUUID().replaceAll("-", "")}`;
}

export function explicitSession(req: Request): string | null {
  return (
    req.headers.get("x-gateway-session") ??
    req.headers.get("x-session-id") ??
    req.headers.get("x-opencode-session") ??
    null
  );
}
