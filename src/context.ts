import type { Config, ConfigReloader } from "./config.ts";
import type { ModelRegistry } from "./models.ts";
import type { EgressPool } from "./pool/pool.ts";
import type { Store } from "./store.ts";
import type { UpstreamRunner } from "./upstream/runner.ts";
import type { Logger } from "./util/log.ts";

export interface AppContext {
  cfg: Config;
  reloader: ConfigReloader;
  store: Store;
  pool: EgressPool;
  registry: ModelRegistry;
  runner: UpstreamRunner;
  log: Logger;
  background: Map<string, AbortController>;
  inflight: Set<Promise<unknown>>;
  shutdownCtrl: AbortController;
  startedAt: number;
}

/**
 * Link `ctx.shutdownCtrl.signal` and an optional request/parent signal into one
 * child `AbortController`, returning a `cleanup` callback to detach listeners.
 */
export function linkAbortSignal(
  ctx: AppContext,
  reqSignal?: AbortSignal,
  extraSignal?: AbortSignal,
): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  const sources = [ctx.shutdownCtrl?.signal, reqSignal, extraSignal].filter(
    (s): s is AbortSignal => Boolean(s),
  );

  for (const s of sources) {
    if (s.aborted) {
      controller.abort(s.reason);
      return { controller, cleanup: () => {} };
    }
  }

  const listeners: Array<{ signal: AbortSignal; fn: () => void }> = [];
  const cleanup = () => {
    for (const { signal, fn } of listeners) {
      signal.removeEventListener("abort", fn);
    }
    listeners.length = 0;
  };

  for (const s of sources) {
    const fn = () => {
      controller.abort(s.reason);
      cleanup();
    };
    s.addEventListener("abort", fn, { once: true });
    listeners.push({ signal: s, fn });
  }

  return { controller, cleanup };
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
