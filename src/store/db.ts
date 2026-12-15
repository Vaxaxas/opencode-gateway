import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { utcDay } from "../util/text.ts";

export interface CleanupOptions {
  now?: number;
  requestLogTtlMs?: number;
  sessionTtlMs?: number;
  conversationTtlMs?: number;
  quotaRetentionDays?: number;
}

export interface CleanupCounts {
  responses: number;
  affinities: number;
  requestLogs: number;
  sessions: number;
  conversations: number;
  quotas: number;
}

export function serializeJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function parseJson<T>(value: string | null): T | null {
  if (value == null) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export type StorageErrorHandler = (op: string, err: unknown) => void;

export function isStorageFullError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code ?? "");
  if (code === "SQLITE_FULL" || code.startsWith("SQLITE_IOERR")) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /database or disk is full|no space left|disk i\/o error/i.test(msg);
}

export class StoreDb {
  readonly db: Database;
  private closed = false;
  private lastStorageWarnAt = 0;
  private writeFailures = 0;

  constructor(
    path: string,
    private readonly onStorageError?: StorageErrorHandler,
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get storageWriteFailures(): number {
    return this.writeFailures;
  }

  /**
   * Run a non-fatal SQLite write while degrading gracefully on disk-full / I/O
   * errors (`SQLITE_FULL`, `SQLITE_IOERR*`) so live inference requests keep
   * succeeding even when the host filesystem runs out of space.
   */
  runBestEffort<T>(op: string, fallback: T, fn: () => T): T {
    if (this.closed) return fallback;
    try {
      return fn();
    } catch (err) {
      if (!isStorageFullError(err)) throw err;
      this.writeFailures++;
      const now = Date.now();
      if (this.onStorageError && now - this.lastStorageWarnAt >= 30_000) {
        this.lastStorageWarnAt = now;
        try {
          this.onStorageError(op, err);
        } catch {
          // ignore logger failure
        }
      }
      return fallback;
    }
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
      CREATE INDEX IF NOT EXISTS idx_sessions_last_used ON sessions(last_used_at);

      CREATE TABLE IF NOT EXISTS responses (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        tenant_id TEXT,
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
      CREATE INDEX IF NOT EXISTS idx_responses_status ON responses(status);

      CREATE TABLE IF NOT EXISTS media_blobs (
        sha256 TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        data TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_media_blobs_expiry ON media_blobs(expires_at);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at);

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
      CREATE INDEX IF NOT EXISTS idx_affinity_expires_route ON affinity(expires_at, route_id);
      CREATE INDEX IF NOT EXISTS idx_affinity_route ON affinity(route_id);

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
      CREATE INDEX IF NOT EXISTS idx_quotas_day ON quotas(day);

      CREATE TABLE IF NOT EXISTS route_state (
        route_id TEXT PRIMARY KEY,
        url_hash TEXT,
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
    this.ensureColumn("responses", "tenant_id", "TEXT");
    this.ensureColumn("conversations", "tenant_id", "TEXT");
    this.ensureColumn("route_state", "url_hash", "TEXT");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  checkpoint(mode: "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE" = "TRUNCATE"): void {
    if (this.closed) return;
    try {
      this.db.exec(`PRAGMA wal_checkpoint(${mode});`);
    } catch {
      // Ignore checkpoint errors (e.g., busy or in-memory databases)
    }
  }

  cleanup(opts: CleanupOptions = {}): CleanupCounts {
    const empty: CleanupCounts = {
      responses: 0,
      affinities: 0,
      requestLogs: 0,
      sessions: 0,
      conversations: 0,
      quotas: 0,
    };
    return this.runBestEffort("cleanup", empty, () => {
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
        this.db.query("DELETE FROM media_blobs WHERE expires_at < ?").run(now);
        return { responses, affinities, requestLogs, sessions, conversations, quotas };
      });
      const result = tx();
      if (
        result.responses +
          result.affinities +
          result.requestLogs +
          result.sessions +
          result.conversations +
          result.quotas >
        0
      ) {
        this.checkpoint("TRUNCATE");
      }
      return result;
    });
  }

  close(): void {
    if (this.closed) return;
    this.checkpoint("TRUNCATE");
    this.closed = true;
    this.db.close();
  }
}
