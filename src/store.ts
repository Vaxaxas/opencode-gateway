import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ChatMessage, TokenUsage } from "./upstream/types.ts";
import { utcDay } from "./util/text.ts";

export interface StoredResponse {
  id: string;
  sessionKey: string;
  requestedModel: string;
  upstreamModel: string;
  createdAt: number;
  completedAt: number | null;
  status: string;
  store: boolean;
  previousResponseId: string | null;
  conversationId: string | null;
  response: Record<string, unknown> | null;
  context: ChatMessage[];
  inputItems: unknown[];
  outputItems: unknown[];
  usage: TokenUsage | null;
  expiresAt: number;
}

export interface SessionRecord {
  key: string;
  upstreamSessionId: string;
  projectId: string;
  createdAt: number;
  lastUsedAt: number;
  requestedModel: string | null;
  country: string | null;
  routeId: string | null;
}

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
  egressIp: string | null;
  egressKey: string | null;
  country: string | null;
  latencyMs: number | null;
  healthy: number;
  checkedAt: number | null;
  lastError: string | null;
}

function j(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function p<T>(value: string | null): T | null {
  if (value == null) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export class Store {
  readonly db: Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        key TEXT PRIMARY KEY,
        upstream_session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        requested_model TEXT,
        country TEXT,
        route_id TEXT
      );

      CREATE TABLE IF NOT EXISTS responses (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        requested_model TEXT NOT NULL,
        upstream_model TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        completed_at INTEGER,
        status TEXT NOT NULL,
        store INTEGER NOT NULL,
        previous_response_id TEXT,
        conversation_id TEXT,
        response_json TEXT,
        context_json TEXT,
        input_json TEXT,
        output_json TEXT,
        usage_json TEXT,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_responses_session ON responses(session_key);
      CREATE INDEX IF NOT EXISTS idx_responses_expiry ON responses(expires_at);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_items (
        conversation_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        item_json TEXT NOT NULL,
        PRIMARY KEY (conversation_id, idx)
      );

      CREATE TABLE IF NOT EXISTS affinity (
        session_key TEXT PRIMARY KEY,
        route_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quotas (
        egress_key TEXT NOT NULL,
        day TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        blocked_until INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (egress_key, day)
      );

      CREATE TABLE IF NOT EXISTS route_state (
        route_id TEXT PRIMARY KEY,
        egress_ip TEXT,
        egress_key TEXT,
        country TEXT,
        latency_ms INTEGER,
        healthy INTEGER NOT NULL DEFAULT 0,
        checked_at INTEGER,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS request_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        endpoint TEXT NOT NULL,
        model TEXT,
        route_id TEXT,
        status INTEGER NOT NULL,
        latency_ms INTEGER,
        tokens_in INTEGER,
        tokens_out INTEGER,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_request_log_at ON request_log(at);
    `);
  }

  // ---- sessions ----------------------------------------------------------

  getSession(key: string): SessionRecord | null {
    const row = this.db
      .query(
        `SELECT key, upstream_session_id, project_id, created_at, last_used_at,
                requested_model, country, route_id
           FROM sessions WHERE key = ?`,
      )
      .get(key) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      key: String(row.key),
      upstreamSessionId: String(row.upstream_session_id),
      projectId: String(row.project_id),
      createdAt: Number(row.created_at),
      lastUsedAt: Number(row.last_used_at),
      requestedModel: row.requested_model == null ? null : String(row.requested_model),
      country: row.country == null ? null : String(row.country),
      routeId: row.route_id == null ? null : String(row.route_id),
    };
  }

  upsertSession(record: SessionRecord): void {
    this.db
      .query(
        `INSERT INTO sessions
           (key, upstream_session_id, project_id, created_at, last_used_at, requested_model, country, route_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           last_used_at = excluded.last_used_at,
           requested_model = COALESCE(excluded.requested_model, sessions.requested_model),
           country = COALESCE(excluded.country, sessions.country),
           route_id = COALESCE(excluded.route_id, sessions.route_id)`,
      )
      .run(
        record.key,
        record.upstreamSessionId,
        record.projectId,
        record.createdAt,
        record.lastUsedAt,
        record.requestedModel,
        record.country,
        record.routeId,
      );
  }

  touchSession(key: string, requestedModel?: string, country?: string): void {
    this.db
      .query(
        `UPDATE sessions SET last_used_at = ?,
           requested_model = COALESCE(?, requested_model),
           country = COALESCE(?, country)
         WHERE key = ?`,
      )
      .run(Date.now(), requestedModel ?? null, country ?? null, key);
  }

  setSessionRoute(key: string, routeId: string, country: string | null): void {
    // The route row is authoritative. COALESCE here would keep the old
    // country after a cross-country failover and filter the new affinity out
    // of the next acquisition.
    this.db
      .query("UPDATE sessions SET route_id = ?, country = ?, last_used_at = ? WHERE key = ?")
      .run(routeId, country, Date.now(), key);
  }

  // ---- responses ---------------------------------------------------------

  putResponse(r: StoredResponse): void {
    this.db
      .query(
        `INSERT INTO responses
           (id, session_key, requested_model, upstream_model, created_at, completed_at, status,
            store, previous_response_id, conversation_id, response_json, context_json,
            input_json, output_json, usage_json, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           completed_at = excluded.completed_at,
           status = excluded.status,
           response_json = excluded.response_json,
           context_json = excluded.context_json,
           input_json = excluded.input_json,
           output_json = excluded.output_json,
           usage_json = excluded.usage_json,
           expires_at = excluded.expires_at`,
      )
      .run(
        r.id,
        r.sessionKey,
        r.requestedModel,
        r.upstreamModel,
        r.createdAt,
        r.completedAt,
        r.status,
        r.store ? 1 : 0,
        r.previousResponseId,
        r.conversationId,
        r.response ? j(r.response) : null,
        j(r.context),
        j(r.inputItems),
        j(r.outputItems),
        r.usage ? j(r.usage) : null,
        r.expiresAt,
      );
  }

  getResponse(id: string): StoredResponse | null {
    const row = this.db.query("SELECT * FROM responses WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      id: String(row.id),
      sessionKey: String(row.session_key),
      requestedModel: String(row.requested_model),
      upstreamModel: String(row.upstream_model),
      createdAt: Number(row.created_at),
      completedAt: row.completed_at == null ? null : Number(row.completed_at),
      status: String(row.status),
      store: Number(row.store) === 1,
      previousResponseId: row.previous_response_id == null ? null : String(row.previous_response_id),
      conversationId: row.conversation_id == null ? null : String(row.conversation_id),
      response: p<Record<string, unknown>>(row.response_json as string | null),
      context: p<ChatMessage[]>(row.context_json as string | null) ?? [],
      inputItems: p<unknown[]>(row.input_json as string | null) ?? [],
      outputItems: p<unknown[]>(row.output_json as string | null) ?? [],
      usage: p<TokenUsage>(row.usage_json as string | null),
      expiresAt: Number(row.expires_at),
    };
  }

  patchResponse(id: string, patch: Partial<Pick<StoredResponse, "completedAt" | "status" | "response" | "outputItems" | "usage">>): void {
    const current = this.getResponse(id);
    if (!current) return;
    this.putResponse({ ...current, ...patch });
  }

  deleteResponse(id: string): boolean {
    const result = this.db.query("DELETE FROM responses WHERE id = ?").run(id);
    return result.changes > 0;
  }

  cleanup(opts: {
    now?: number;
    requestLogTtlMs?: number;
    sessionTtlMs?: number;
    conversationTtlMs?: number;
    quotaRetentionDays?: number;
  } = {}): {
    responses: number;
    affinities: number;
    requestLogs: number;
    sessions: number;
    conversations: number;
    quotas: number;
  } {
    const now = opts.now ?? Date.now();
    const requestLogCutoff = now - (opts.requestLogTtlMs ?? 14 * 86_400_000);
    const sessionCutoff = now - (opts.sessionTtlMs ?? 7 * 86_400_000);
    const conversationCutoff = now - (opts.conversationTtlMs ?? 7 * 86_400_000);
    const quotaCutoffDay = utcDay(now - (opts.quotaRetentionDays ?? 30) * 86_400_000);

    const tx = this.db.transaction(() => {
      const responses = this.db.query("DELETE FROM responses WHERE expires_at < ?").run(now).changes;
      const affinities = this.db.query("DELETE FROM affinity WHERE expires_at < ?").run(now).changes;
      const requestLogs = this.db.query("DELETE FROM request_log WHERE at < ?").run(requestLogCutoff).changes;
      const sessions = this.db
        .query(
          `DELETE FROM sessions
            WHERE last_used_at < ?
              AND key NOT IN (SELECT session_key FROM affinity)
              AND key NOT IN (SELECT session_key FROM responses)`,
        )
        .run(sessionCutoff).changes;
      const conversations = this.db
        .query("DELETE FROM conversations WHERE updated_at < ?")
        .run(conversationCutoff).changes;
      if (conversations > 0) {
        this.db.query("DELETE FROM conversation_items WHERE conversation_id NOT IN (SELECT id FROM conversations)").run();
      }
      const quotas = this.db.query("DELETE FROM quotas WHERE day < ?").run(quotaCutoffDay).changes;
      return { responses, affinities, requestLogs, sessions, conversations, quotas };
    });
    return tx();
  }

  cleanupResponses(now = Date.now()): number {
    return this.cleanup({ now }).responses;
  }

  /** Mark background responses left non-terminal by a previous process. */
  markInterruptedResponses(now = Date.now()): number {
    const rows = this.db
      .query("SELECT id, response_json FROM responses WHERE status IN ('queued', 'in_progress')")
      .all() as Array<{ id: string; response_json: string | null }>;
    if (rows.length === 0) return 0;
    const completedAt = Math.floor(now / 1000);
    const update = this.db.query(
      "UPDATE responses SET status = 'failed', completed_at = ?, response_json = ? WHERE id = ?",
    );
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        const response = p<Record<string, unknown>>(row.response_json) ?? {};
        response.status = "failed";
        response.completed_at = completedAt;
        response.error = {
          code: "gateway_restarted",
          message: "The gateway restarted before this response completed",
        };
        update.run(completedAt, j(response), row.id);
      }
    });
    tx();
    return rows.length;
  }

  // ---- conversations -----------------------------------------------------

  ensureConversation(id: string): void {
    const now = Date.now();
    this.db
      .query("INSERT OR IGNORE INTO conversations (id, created_at, updated_at) VALUES (?, ?, ?)")
      .run(id, now, now);
  }

  getConversationItems(id: string): unknown[] {
    const rows = this.db
      .query("SELECT item_json FROM conversation_items WHERE conversation_id = ? ORDER BY idx ASC")
      .all(id) as Array<{ item_json: string }>;
    return rows.map((r) => p<unknown>(r.item_json)).filter((v) => v != null);
  }

  appendConversationItems(id: string, items: unknown[]): void {
    if (items.length === 0) return;
    this.ensureConversation(id);
    const row = this.db
      .query("SELECT COALESCE(MAX(idx), -1) AS max_idx FROM conversation_items WHERE conversation_id = ?")
      .get(id) as { max_idx: number } | null;
    let idx = (row?.max_idx ?? -1) + 1;
    const insert = this.db.query(
      "INSERT INTO conversation_items (conversation_id, idx, item_json) VALUES (?, ?, ?)",
    );
    const tx = this.db.transaction((entries: unknown[]) => {
      for (const item of entries) {
        insert.run(id, idx++, j(item));
      }
      this.db.query("UPDATE conversations SET updated_at = ? WHERE id = ?").run(Date.now(), id);
    });
    tx(items);
  }

  // ---- affinity ----------------------------------------------------------

  getAffinity(sessionKey: string): { routeId: string; expiresAt: number } | null {
    const row = this.db
      .query("SELECT route_id, expires_at FROM affinity WHERE session_key = ? AND expires_at > ?")
      .get(sessionKey, Date.now()) as { route_id: string; expires_at: number } | null;
    return row ? { routeId: row.route_id, expiresAt: Number(row.expires_at) } : null;
  }

  setAffinity(sessionKey: string, routeId: string, ttlMs: number): void {
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO affinity (session_key, route_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_key) DO UPDATE SET route_id = excluded.route_id,
           created_at = excluded.created_at, expires_at = excluded.expires_at`,
      )
      .run(sessionKey, routeId, now, now + ttlMs);
  }

  clearAffinity(sessionKey: string): void {
    this.db.query("DELETE FROM affinity WHERE session_key = ?").run(sessionKey);
  }

  clearAffinitiesForRoute(routeId: string): number {
    return this.db.query("DELETE FROM affinity WHERE route_id = ?").run(routeId).changes;
  }

  affinityCounts(): Record<string, number> {
    const rows = this.db
      .query("SELECT route_id, COUNT(*) AS n FROM affinity WHERE expires_at > ? GROUP BY route_id")
      .all(Date.now()) as Array<{ route_id: string; n: number }>;
    return Object.fromEntries(rows.map((r) => [r.route_id, Number(r.n)]));
  }

  listAffinities(): Array<{ sessionKey: string; routeId: string; expiresAt: number; lastUsedAt: number }> {
    const rows = this.db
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
    const row = this.db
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
    this.db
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
  }

  blockQuota(egressKey: string, day: string, until: number): void {
    this.db
      .query(
        `INSERT INTO quotas (egress_key, day, requests, tokens_in, tokens_out, blocked_until, updated_at)
         VALUES (?, ?, 0, 0, 0, ?, ?)
         ON CONFLICT(egress_key, day) DO UPDATE SET
           blocked_until = MAX(quotas.blocked_until, excluded.blocked_until),
           updated_at = excluded.updated_at`,
      )
      .run(egressKey, day, until, Date.now());
  }

  unblockQuota(egressKey: string, day: string): void {
    this.db
      .query("UPDATE quotas SET blocked_until = 0, updated_at = ? WHERE egress_key = ? AND day = ?")
      .run(Date.now(), egressKey, day);
  }

  /**
   * Move a route-level fallback quota bucket to the real egress-IP bucket.
   * Used when a 429 is recorded before the first successful probe.
   */
  mergeQuota(fromKey: string, toKey: string): void {
    if (!fromKey || fromKey === toKey) return;
    const rows = this.db.query("SELECT * FROM quotas WHERE egress_key = ?").all(fromKey) as Array<
      Record<string, unknown>
    >;
    if (rows.length === 0) return;
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        this.db
          .query(
            `INSERT INTO quotas (egress_key, day, requests, tokens_in, tokens_out, blocked_until, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(egress_key, day) DO UPDATE SET
               requests = quotas.requests + excluded.requests,
               tokens_in = quotas.tokens_in + excluded.tokens_in,
               tokens_out = quotas.tokens_out + excluded.tokens_out,
               blocked_until = MAX(quotas.blocked_until, excluded.blocked_until),
               updated_at = MAX(quotas.updated_at, excluded.updated_at)`,
          )
          .run(
            toKey,
            String(row.day),
            Number(row.requests ?? 0),
            Number(row.tokens_in ?? 0),
            Number(row.tokens_out ?? 0),
            Number(row.blocked_until ?? 0),
            Number(row.updated_at ?? Date.now()),
          );
      }
      this.db.query("DELETE FROM quotas WHERE egress_key = ?").run(fromKey);
    });
    tx();
  }

  quotaRows(day: string): QuotaRecord[] {
    const rows = this.db.query("SELECT * FROM quotas WHERE day = ? ORDER BY requests DESC").all(day) as Array<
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
    this.db
      .query(
        `INSERT INTO route_state
           (route_id, egress_ip, egress_key, country, latency_ms, healthy, checked_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(route_id) DO UPDATE SET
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
        r.egressIp,
        r.egressKey,
        r.country,
        r.latencyMs,
        r.healthy,
        r.checkedAt,
        r.lastError,
      );
  }

  loadRouteStates(): RouteStateRecord[] {
    const rows = this.db.query("SELECT * FROM route_state").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      routeId: String(row.route_id),
      egressIp: row.egress_ip == null ? null : String(row.egress_ip),
      egressKey: row.egress_key == null ? null : String(row.egress_key),
      country: row.country == null ? null : String(row.country),
      latencyMs: row.latency_ms == null ? null : Number(row.latency_ms),
      healthy: Number(row.healthy),
      checkedAt: row.checked_at == null ? null : Number(row.checked_at),
      lastError: row.last_error == null ? null : String(row.last_error),
    }));
  }

  // ---- request log / stats ----------------------------------------------

  logRequest(entry: {
    endpoint: string;
    model?: string;
    routeId?: string;
    status: number;
    latencyMs?: number;
    tokensIn?: number;
    tokensOut?: number;
    error?: string;
  }): void {
    this.db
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
  }

  stats(): Record<string, unknown> {
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const total = this.db
      .query("SELECT COUNT(*) AS n, AVG(latency_ms) AS avg FROM request_log WHERE at >= ?")
      .get(since) as { n: number; avg: number | null };
    const errors = this.db
      .query("SELECT COUNT(*) AS n FROM request_log WHERE at >= ? AND status >= 400 AND status <> 499")
      .get(since) as { n: number };
    const byRoute = this.db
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
      byRoute,
    };
  }

  recentRequests(limit = 40): Array<Record<string, unknown>> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db
      .query(
        `SELECT id, at, endpoint, model, route_id, status, latency_ms, tokens_in, tokens_out, error
         FROM request_log ORDER BY id DESC LIMIT ?`,
      )
      .all(safeLimit) as Array<Record<string, unknown>>;
  }

  close(): void {
    this.db.close();
  }
}
