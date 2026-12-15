import type { TokenUsage } from "../upstream/types.ts";

export type RouteHealth = "unknown" | "healthy" | "unhealthy";

/** Distinguishes an exhausted IP bucket from RPM/concurrency backpressure. */
export const QUOTA_EXHAUSTED_CODE = "egress_quota_exhausted";

export const LOW_USAGE_ACTIVE_THRESHOLD = 30;

export interface Route {
  id: string;
  url: string | null;
  label: string;
  tier: number;
  configuredCountry: string | null;
  egressIp: string | null;
  egressKey: string | null;
  /**
   * Latched identity scope for upstream session/project derivation. Preserves
   * continuity when the first probe discovers `egressKey` after pre-probe traffic,
   * and rotates immediately when a known `egressKey` changes to a different IP.
   */
  identityScope: string | null;
  country: string | null;
  latencyMs: number | null;
  ewmaLatencyMs: number | null;
  health: RouteHealth;
  failures: number;
  probeFailures: number;
  halfOpenInFlight: boolean;
  lastSuccessAt: number;
  cooldownUntil: number;
  cooldownReason: "rate_limit" | "error" | null;
  quotaUntil: number;
  active: number;
  lastRequestAt: number;
  lastProbeAt: number;
  lastError: string | null;
  rpm: number[];
}

export interface LeaseResult {
  ok: boolean;
  status: number;
  retryAfterMs?: number;
  usage?: TokenUsage;
  latencyMs?: number;
  quotaExhausted?: boolean;
  /** Count the request against the IP bucket even though the attempt failed. */
  countQuota?: boolean;
  /** Defer clearing other sessions' affinities on this egress until failover completes. */
  deferClearAffinities?: boolean;
  /** Suspected upstream runtime gate 429 (do not mark egress quota-exhausted or cooled). */
  gateRejected?: boolean;
  error?: string;
}

export interface AcquireOptions {
  sessionKey: string;
  requestedModel?: string;
  country?: string | null;
  allowQuotaFailover?: boolean;
  exclude?: Set<string>;
  signal?: AbortSignal;
  /** Internal: the country pin was already lifted for this acquisition. */
  ignoreCountry?: boolean;
}

export interface UsableCheck {
  ok: boolean;
  reason?: string;
  waitMs?: number;
  halfOpen?: boolean;
}

export interface Assignment {
  routeId: string;
  expiresAt: number;
  lastUsedAt: number;
}

export interface LeaseReleaser {
  release(route: Route, result: LeaseResult, sessionKey?: string, halfOpen?: boolean): void;
}

export class RouteLease {
  private released = false;
  readonly route: Route;
  private readonly releaser: LeaseReleaser;
  private readonly sessionKey: string;
  private readonly halfOpen: boolean;

  constructor(releaser: LeaseReleaser, route: Route, sessionKey: string, halfOpen = false) {
    this.releaser = releaser;
    this.route = route;
    this.sessionKey = sessionKey;
    this.halfOpen = halfOpen;
  }

  release(result: LeaseResult): void {
    if (this.released) return;
    this.released = true;
    this.releaser.release(this.route, result, this.sessionKey, this.halfOpen);
  }
}
