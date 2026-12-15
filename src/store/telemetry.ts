import type { StoreDb } from "./db.ts";

export interface RequestLogEntry {
  endpoint: string;
  model?: string;
  routeId?: string;
  status: number;
  latencyMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  error?: string;
}

export class TelemetryStore {
  constructor(private readonly core: StoreDb) {}

  logRequest(entry: RequestLogEntry): void {
    this.core.runBestEffort("logRequest", undefined, () => {
      this.core.db
        .query(
          `INSERT INTO request_log (at, endpoint, model, route_id, status, latency_ms, tokens_in, tokens_out, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          Date.now(),
          entry.endpoint,
          entry.model ?? null,
          entry.routeId ?? null,
          entry.status,
          entry.latencyMs ?? null,
          entry.tokensIn ?? null,
          entry.tokensOut ?? null,
          entry.error ?? null,
        );
    });
  }

  stats(): Record<string, unknown> {
    if (this.core.isClosed) {
      return {
        requests24h: 0,
        errors24h: 0,
        avgLatencyMs: null,
        storageWriteFailures: this.core.storageWriteFailures,
        byRoute: [],
      };
    }
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const total = this.core.db
      .query("SELECT COUNT(*) AS n, AVG(latency_ms) AS avg FROM request_log WHERE at >= ?")
      .get(since) as { n: number; avg: number | null };
    const errors = this.core.db
      .query("SELECT COUNT(*) AS n FROM request_log WHERE at >= ? AND status >= 400 AND status <> 499")
      .get(since) as { n: number };
    const byRoute = this.core.db
      .query(
        `SELECT route_id, COUNT(*) AS n,
                SUM(CASE WHEN status >= 400 AND status <> 499 THEN 1 ELSE 0 END) AS errors
         FROM request_log WHERE at >= ? GROUP BY route_id ORDER BY n DESC`,
      )
      .all(since);
    return {
      requests24h: total.n,
      errors24h: errors.n,
      avgLatencyMs: total.avg == null ? null : Math.round(total.avg),
      storageWriteFailures: this.core.storageWriteFailures,
      byRoute,
    };
  }

  recentRequests(limit = 40): Array<Record<string, unknown>> {
    if (this.core.isClosed) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.core.db
      .query(
        `SELECT id, at, endpoint, model, route_id, status, latency_ms, tokens_in, tokens_out, error
         FROM request_log ORDER BY id DESC LIMIT ?`,
      )
      .all(safeLimit) as Array<Record<string, unknown>>;
  }
}
