import type { Config, ProxyConfig } from "../config.ts";
import type { Store } from "../store.ts";
import { raceWithAbort } from "../util/http.ts";
import { shortHash } from "../util/ids.ts";
import type { Logger } from "../util/log.ts";
import { normalizeEgressIp, sleep } from "../util/text.ts";
import { probeEgress, type ProbeResult } from "./probe.ts";
import { updateEwmaLatency } from "./strategy.ts";
import type { Route } from "./types.ts";

export class RouteProber {
  private probeTimer?: ReturnType<typeof setTimeout>;
  private activeProbe: Promise<void> | null = null;
  private probeCtrl: AbortController | null = null;
  private probing = false;
  private pendingProbe = false;
  private running = false;
  private stopped = false;
  lastProbePass = 0;

  constructor(
    private cfg: Config,
    private readonly store: Store,
    private readonly log: Logger,
    private readonly getRoutes: () => Route[],
    private readonly isReadyFn: () => boolean,
  ) {}

  private scheduleNext(): void {
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = undefined;
    }
    if (this.stopped || !this.running || this.cfg.probeIntervalMs <= 0) return;
    // Apply +-15% jitter so periodic probes do not fire on an exact fleet-wide cadence.
    const jitteredMs = Math.max(100, Math.round(this.cfg.probeIntervalMs * (0.85 + Math.random() * 0.3)));
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined;
      if (this.stopped || !this.running || this.cfg.probeIntervalMs <= 0) return;
      void this.probeAll().finally(() => this.scheduleNext());
    }, jitteredMs);
    this.probeTimer.unref?.();
  }

  setConfig(cfg: Config): void {
    const prevInterval = this.cfg.probeIntervalMs;
    this.cfg = cfg;
    if (this.stopped || !this.running) return;
    if (prevInterval !== cfg.probeIntervalMs) {
      this.scheduleNext();
    }
  }

  start(): void {
    this.stopped = false;
    this.running = true;
    if (this.probeTimer) return;
    if (this.cfg.probeIntervalMs <= 0) {
      this.log.info("egress probing disabled by config");
      return;
    }
    void this.probeAll();
    this.scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
    this.pendingProbe = false;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    this.probeCtrl?.abort(new Error("pool stopped"));
  }

  async drain(timeoutMs = 5_000): Promise<void> {
    this.stop();
    const pending = this.activeProbe;
    if (!pending) return;
    if (timeoutMs <= 0) {
      await pending.catch(() => {});
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending.catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async probeAll(): Promise<void> {
    if (this.stopped) return;
    if (this.probing) {
      this.pendingProbe = true;
      return this.activeProbe ?? Promise.resolve();
    }
    this.probing = true;
    const ctrl = new AbortController();
    this.probeCtrl = ctrl;

    let run!: Promise<void>;
    run = (async () => {
      try {
        do {
          if (this.stopped || ctrl.signal.aborted) break;
          this.pendingProbe = false;
          const routes = this.getRoutes();
          const includeDirect =
            this.cfg.egressMode === "direct" ||
            (this.cfg.egressMode === "auto" && this.cfg.allowDirect);
          const includeProxies = this.cfg.egressMode !== "direct";
          const proxyQueue = includeProxies ? routes.filter((r) => !!r.url) : [];
          // Randomize proxy probe order each pass to avoid a fixed fleet-wide probe sequence.
          for (let i = proxyQueue.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const tmp = proxyQueue[i]!;
            proxyQueue[i] = proxyQueue[j]!;
            proxyQueue[j] = tmp;
          }
          const queue: Route[] = [];
          if (includeDirect) {
            const direct = routes.find((r) => !r.url);
            if (direct) queue.push(direct);
          }
          queue.push(...proxyQueue);

          let cursor = 0;
          const workers = Array.from({ length: Math.max(1, this.cfg.probeConcurrency) }, async () => {
            while (!this.stopped && !ctrl.signal.aborted && cursor < queue.length) {
              const route = queue[cursor++]!;
              await this.probe(route, ctrl.signal);
            }
          });
          await Promise.allSettled(workers);
          if (!this.stopped && !ctrl.signal.aborted) {
            this.lastProbePass = Date.now();
          }
        } while (this.pendingProbe && !this.stopped && !ctrl.signal.aborted);
      } finally {
        this.probing = false;
        if (this.probeCtrl === ctrl) this.probeCtrl = null;
        if (this.activeProbe === run) this.activeProbe = null;
      }
    })();

    this.activeProbe = run;
    return run;
  }

  /**
   * Probe one egress. A single failed probe is not enough to take a route out
   * of service: probes share the tunnel with real traffic, so a timeout during
   * a burst can be a false negative. Two consecutive failures are required,
   * and a failure is discarded when a real request succeeded while the probe
   * was still in flight.
   */
  private async probe(route: Route, signal: AbortSignal): Promise<void> {
    if (this.stopped || signal.aborted) return;
    const startedAt = Date.now();
    const proxy: ProxyConfig | null = route.url
      ? {
          id: route.id,
          url: route.url,
          label: route.label,
          country: route.configuredCountry ?? undefined,
          tier: route.tier,
        }
      : null;
    const result = await this.probeWithTimeout(proxy, signal);
    if (this.stopped || signal.aborted || this.store.isClosed) return;

    route.lastProbeAt = Date.now();
    route.latencyMs = result.latencyMs;
    route.lastError = result.error;
    if (result.ok) {
      const recovered = route.health === "unhealthy";
      route.health = "healthy";
      route.failures = 0;
      route.probeFailures = 0;
      route.halfOpenInFlight = false;
      if (route.cooldownReason !== "rate_limit") {
        route.cooldownUntil = 0;
        route.cooldownReason = null;
      }
      route.ewmaLatencyMs = updateEwmaLatency(route.ewmaLatencyMs, result.latencyMs);
      if (result.ip) {
        const prevKey = route.egressKey;
        const nextKey = result.egressKey ?? normalizeEgressIp(result.ip).key;
        route.egressIp = result.ip;
        route.egressKey = nextKey;
        if (prevKey === null) {
          // First probe discovery: keep any pre-probe latched scope for this same IP.
          if (!route.identityScope) route.identityScope = nextKey;
        } else if (prevKey !== nextKey) {
          // Underlying exit IP actually changed (e.g. rotating proxy / reconnect):
          // rotate identityScope immediately so the new IP never reuses the old IP's IDs.
          route.identityScope = nextKey;
        }
        const fallbackKey = `route:${route.id}`;
        if (route.egressKey !== fallbackKey) {
          // A 429 can arrive before the first probe and be recorded under the
          // route-level fallback key. Move that block to the real IP bucket so
          // the exhausted IP is not immediately used again.
          this.store.mergeQuota(fallbackKey, route.egressKey);
        }
      }
      route.country = (result.country ?? route.country)?.toUpperCase() ?? null;
      if (recovered) {
        this.log.info("egress recovered", {
          route: route.id,
          egress: route.egressIp,
          country: route.country,
          latencyMs: result.latencyMs,
        });
      }
    } else if (route.lastSuccessAt > startedAt) {
      // The probe was slow, but a live request completed after it began. The
      // tunnel is demonstrably working; do not punish the route for a stale
      // probe result.
      route.probeFailures = 0;
      route.lastError = null;
      this.log.debug("ignoring stale probe failure; traffic succeeded meanwhile", {
        route: route.id,
        probeLatencyMs: result.latencyMs,
        error: result.error,
      });
    } else {
      route.probeFailures++;
      if (route.probeFailures >= this.cfg.probeFailureThreshold) {
        const wasHealthy = route.health === "healthy";
        route.health = "unhealthy";
        route.cooldownUntil = Math.max(route.cooldownUntil, Date.now() + this.cfg.quarantineMs);
        route.cooldownReason = "error";
        if (wasHealthy) {
          this.log.warn("egress marked unhealthy after repeated probe failures", {
            route: route.id,
            egress: route.egressIp,
            failures: route.probeFailures,
            latencyMs: result.latencyMs,
            error: result.error,
          });
        }
      } else {
        this.log.warn("egress probe failed; keeping route in service", {
          route: route.id,
          egress: route.egressIp,
          failures: route.probeFailures,
          threshold: this.cfg.probeFailureThreshold,
          latencyMs: result.latencyMs,
          error: result.error,
        });
      }
    }
    this.store.saveRouteState({
      routeId: route.id,
      urlHash: shortHash("egress-url", route.url ?? "direct"),
      egressIp: route.egressIp,
      egressKey: route.egressKey,
      country: route.country,
      latencyMs: route.latencyMs,
      healthy: route.health === "healthy" ? 1 : 0,
      checkedAt: route.lastProbeAt,
      lastError: route.lastError,
    });
    this.log.debug("egress probe", {
      route: route.id,
      ok: result.ok,
      egress: route.egressIp,
      country: route.country,
      latencyMs: result.latencyMs,
      error: result.error,
    });
  }

  /**
   * Bun's proxy fetch does not always honour `AbortSignal.timeout` when a
   * tunnel stalls. Race the probe against a hard deadline so one stuck route
   * cannot leave `probeAll()` (and the next sweep) blocked indefinitely.
   */
  private async probeWithTimeout(proxy: ProxyConfig | null, parentSignal?: AbortSignal): Promise<ProbeResult> {
    const started = Date.now();
    const deadlineMs = Math.max(5_000, this.cfg.probeTimeoutMs * 3 + 2_000);
    try {
      return await raceWithAbort(
        (sig) => probeEgress(proxy, this.cfg, this.cfg.probeTimeoutMs, sig),
        deadlineMs,
        "probe hard timeout",
        parentSignal,
      );
    } catch (err) {
      return {
        ok: false,
        ip: null,
        egressKey: null,
        country: null,
        latencyMs: Date.now() - started,
        upstreamOk: false,
        error: err instanceof Error ? err.message : "probe hard timeout",
      };
    }
  }

  async waitForReady(maxMs = 20_000): Promise<boolean> {
    const deadline = Date.now() + maxMs;
    while (!this.stopped && Date.now() < deadline) {
      if (this.isReadyFn()) return true;
      await sleep(250);
    }
    return this.isReadyFn();
  }
}
