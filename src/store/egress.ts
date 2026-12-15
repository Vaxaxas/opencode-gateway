import type { StoreDb } from "./db.ts";

export interface QuotaRecord {
  egressKey: string;
  day: string;
  requests: number;
  tokensIn: number;
  tokensOut: number;
  blockedUntil: number;
  updatedAt: number;
}

export interface RouteStateRecord {
  routeId: string;
  urlHash?: string | null;
  egressIp: string | null;
  egressKey: string | null;
  country: string | null;
  latencyMs: number | null;
  healthy: number;
  checkedAt: number | null;
  lastError: string | null;
}

export class EgressStore {
  constructor(private readonly core: StoreDb) {}

  // ---- affinity ----------------------------------------------------------

  getAffinity(sessionKey: string): { routeId: string; expiresAt: number } | null {
    if (this.core.isClosed) return null;
    const row = this.core.db
      .query("SELECT route_id, expires_at FROM affinity WHERE session_key = ? AND expires_at > ?")
      .get(sessionKey, Date.now()) as { route_id: string; expires_at: number } | null;
    return row ? { routeId: row.route_id, expiresAt: Number(row.expires_at) } : null;
  }

  setAffinity(sessionKey: string, routeId: string, ttlMs: number): void {
    this.core.runBestEffort("setAffinity", undefined, () => {
      const now = Date.now();
      this.core.db
        .query(
          `INSERT INTO affinity (session_key, route_id, created_at, expires_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(session_key) DO UPDATE SET route_id = excluded.route_id,
             created_at = excluded.created_at, expires_at = excluded.expires_at`,
        )
        .run(sessionKey, routeId, now, now + ttlMs);
    });
  }

  clearAffinity(sessionKey: string): void {
    this.core.runBestEffort("clearAffinity", undefined, () => {
      this.core.db.query("DELETE FROM affinity WHERE session_key = ?").run(sessionKey);
    });
  }

  clearAffinitiesForRoute(routeId: string): number {
    return this.core.runBestEffort("clearAffinitiesForRoute", 0, () => {
      return this.core.db.query("DELETE FROM affinity WHERE route_id = ?").run(routeId).changes;
    });
  }

  affinityCounts(): Record<string, number> {
    if (this.core.isClosed) return {};
    const rows = this.core.db
      .query("SELECT route_id, COUNT(*) AS n FROM affinity WHERE expires_at > ? GROUP BY route_id")
      .all(Date.now()) as Array<{ route_id: string; n: number }>;
    return Object.fromEntries(rows.map((r) => [r.route_id, Number(r.n)]));
  }

  listAffinities(): Array<{ sessionKey: string; routeId: string; expiresAt: number; lastUsedAt: number }> {
    if (this.core.isClosed) return [];
    const rows = this.core.db
      .query("SELECT session_key, route_id, expires_at, created_at FROM affinity WHERE expires_at > ?")
      .all(Date.now()) as Array<{ session_key: string; route_id: string; expires_at: number; created_at: number }>;
    return rows.map((r) => ({
      sessionKey: String(r.session_key),
      routeId: String(r.route_id),
      expiresAt: Number(r.expires_at),
      lastUsedAt: Number(r.created_at),
    }));
  }

  // ---- quotas ------------------------------------------------------------

  getQuota(egressKey: string, day: string): QuotaRecord | null {
    if (this.core.isClosed) return null;
    const row = this.core.db
      .query("SELECT * FROM quotas WHERE egress_key = ? AND day = ?")
      .get(egressKey, day) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      egressKey: String(row.egress_key),
      day: String(row.day),
      requests: Number(row.requests),
      tokensIn: Number(row.tokens_in),
      tokensOut: Number(row.tokens_out),
      blockedUntil: Number(row.blocked_until),
      updatedAt: Number(row.updated_at),
    };
  }

  incrementQuota(egressKey: string, day: string, tokensIn = 0, tokensOut = 0): void {
    this.core.runBestEffort("incrementQuota", undefined, () => {
      this.core.db
        .query(
          `INSERT INTO quotas (egress_key, day, requests, tokens_in, tokens_out, blocked_until, updated_at)
           VALUES (?, ?, 1, ?, ?, 0, ?)
           ON CONFLICT(egress_key, day) DO UPDATE SET
             requests = quotas.requests + 1,
             tokens_in = quotas.tokens_in + excluded.tokens_in,
             tokens_out = quotas.tokens_out + excluded.tokens_out,
             updated_at = excluded.updated_at`,
        )
        .run(egressKey, day, tokensIn, tokensOut, Date.now());
    });
  }

  blockQuota(egressKey: string, day: string, until: number): void {
    this.core.runBestEffort("blockQuota", undefined, () => {
      this.core.db
        .query(
          `INSERT INTO quotas (egress_key, day, requests, tokens_in, tokens_out, blocked_until, updated_at)
           VALUES (?, ?, 0, 0, 0, ?, ?)
           ON CONFLICT(egress_key, day) DO UPDATE SET
             blocked_until = MAX(quotas.blocked_until, excluded.blocked_until),
             updated_at = excluded.updated_at`,
        )
        .run(egressKey, day, until, Date.now());
    });
  }

  unblockQuota(egressKey: string, day: string): void {
    this.core.runBestEffort("unblockQuota", undefined, () => {
      this.core.db
        .query("UPDATE quotas SET blocked_until = 0, updated_at = ? WHERE egress_key = ? AND day = ?")
        .run(Date.now(), egressKey, day);
    });
  }

  /**
   * Move a route-level fallback quota bucket to the real egress-IP bucket.
   * Used when a 429 is recorded before the first successful probe.
   */
  mergeQuota(fromKey: string, toKey: string): void {
    if (!fromKey || fromKey === toKey) return;
    this.core.runBestEffort("mergeQuota", undefined, () => {
      const tx = this.core.db.transaction(() => {
        const rows = this.core.db.query("SELECT * FROM quotas WHERE egress_key = ?").all(fromKey) as Array<
          Record<string, unknown>
        >;
        if (rows.length === 0) return;
        const upsert = this.core.db.query(
          `INSERT INTO quotas (egress_key, day, requests, tokens_in, tokens_out, blocked_until, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(egress_key, day) DO UPDATE SET
             requests = quotas.requests + excluded.requests,
             tokens_in = quotas.tokens_in + excluded.tokens_in,
             tokens_out = quotas.tokens_out + excluded.tokens_out,
             blocked_until = MAX(quotas.blocked_until, excluded.blocked_until),
             updated_at = MAX(quotas.updated_at, excluded.updated_at)`,
        );
        for (const row of rows) {
          upsert.run(
            toKey,
            String(row.day),
            Number(row.requests ?? 0),
            Number(row.tokens_in ?? 0),
            Number(row.tokens_out ?? 0),
            Number(row.blocked_until ?? 0),
            Number(row.updated_at ?? Date.now()),
          );
        }
        this.core.db.query("DELETE FROM quotas WHERE egress_key = ?").run(fromKey);
      });
      tx();
    });
  }

  quotaRows(day: string): QuotaRecord[] {
    if (this.core.isClosed) return [];
    const rows = this.core.db.query("SELECT * FROM quotas WHERE day = ? ORDER BY requests DESC").all(day) as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => ({
      egressKey: String(row.egress_key),
      day: String(row.day),
      requests: Number(row.requests),
      tokensIn: Number(row.tokens_in),
      tokensOut: Number(row.tokens_out),
      blockedUntil: Number(row.blocked_until),
      updatedAt: Number(row.updated_at),
    }));
  }

  // ---- route state -------------------------------------------------------

  saveRouteState(r: RouteStateRecord): void {
    this.core.runBestEffort("saveRouteState", undefined, () => {
      this.core.db
        .query(
          `INSERT INTO route_state
             (route_id, url_hash, egress_ip, egress_key, country, latency_ms, healthy, checked_at, last_error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(route_id) DO UPDATE SET
             url_hash = excluded.url_hash,
             egress_ip = excluded.egress_ip,
             egress_key = excluded.egress_key,
             country = excluded.country,
             latency_ms = excluded.latency_ms,
             healthy = excluded.healthy,
             checked_at = excluded.checked_at,
             last_error = excluded.last_error`,
        )
        .run(
          r.routeId,
          r.urlHash ?? null,
          r.egressIp,
          r.egressKey,
          r.country,
          r.latencyMs,
          r.healthy,
          r.checkedAt,
          r.lastError,
        );
    });
  }

  loadRouteStates(): RouteStateRecord[] {
    if (this.core.isClosed) return [];
    const rows = this.core.db.query("SELECT * FROM route_state").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      routeId: String(row.route_id),
      urlHash: row.url_hash == null ? null : String(row.url_hash),
      egressIp: row.egress_ip == null ? null : String(row.egress_ip),
      egressKey: row.egress_key == null ? null : String(row.egress_key),
      country: row.country == null ? null : String(row.country),
      latencyMs: row.latency_ms == null ? null : Number(row.latency_ms),
      healthy: Number(row.healthy),
      checkedAt: row.checked_at == null ? null : Number(row.checked_at),
      lastError: row.last_error == null ? null : String(row.last_error),
    }));
  }
}
