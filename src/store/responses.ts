import { createHash } from "node:crypto";
import type { ChatMessage, TokenUsage } from "../upstream/types.ts";
import { parseJson, serializeJson, type StoreDb } from "./db.ts";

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

const BLOB_PREFIX = "gwblob:";
const DATA_IMAGE_RE = /^data:(image\/[^;,]+);base64,([\s\S]+)$/i;

interface BlobEntry {
  mime: string;
  data: string;
}

export class ResponseStore {
  constructor(private readonly core: StoreDb) {}

  private upsertBlob(mime: string, data: string, expiresAt: number): string {
    const sha256 = createHash("sha256").update(mime).update(":").update(data).digest("hex");
    this.core.db
      .query(
        `INSERT INTO media_blobs (sha256, mime, data, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(sha256) DO UPDATE SET
           expires_at = MAX(media_blobs.expires_at, excluded.expires_at)`,
      )
      .run(sha256, mime, data, expiresAt);
    return `${BLOB_PREFIX}${sha256}`;
  }

  private externalizeMedia(value: unknown, expiresAt: number): unknown {
    if (typeof value === "string") {
      const m = DATA_IMAGE_RE.exec(value);
      if (!m) return value;
      return this.upsertBlob(m[1]!.toLowerCase(), m[2]!, expiresAt);
    }
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const next = this.externalizeMedia(item, expiresAt);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : value;
    }
    if (value && typeof value === "object") {
      const rec = value as Record<string, unknown>;
      if (
        rec.type === "base64" &&
        typeof rec.media_type === "string" &&
        rec.media_type.toLowerCase().startsWith("image/") &&
        typeof rec.data === "string" &&
        rec.data.length > 0 &&
        !rec.data.startsWith(BLOB_PREFIX)
      ) {
        const ref = this.upsertBlob(rec.media_type.toLowerCase(), rec.data, expiresAt);
        return { ...rec, data: ref };
      }
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        const next = this.externalizeMedia(v, expiresAt);
        if (next !== v) changed = true;
        out[k] = next;
      }
      return changed ? out : value;
    }
    return value;
  }

  private loadBlob(sha256: string, cache: Map<string, BlobEntry | null>): BlobEntry | null {
    if (cache.has(sha256)) return cache.get(sha256) ?? null;
    const row = this.core.db
      .query("SELECT mime, data FROM media_blobs WHERE sha256 = ?")
      .get(sha256) as { mime: string; data: string } | null;
    const entry = row ? { mime: row.mime, data: row.data } : null;
    cache.set(sha256, entry);
    return entry;
  }

  private hydrateMedia(value: unknown, cache: Map<string, BlobEntry | null>, rawBase64 = false): unknown {
    if (typeof value === "string") {
      if (!value.startsWith(BLOB_PREFIX)) return value;
      const blob = this.loadBlob(value.slice(BLOB_PREFIX.length), cache);
      if (!blob) return "";
      return rawBase64 ? blob.data : `data:${blob.mime};base64,${blob.data}`;
    }
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const next = this.hydrateMedia(item, cache, false);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : value;
    }
    if (value && typeof value === "object") {
      const rec = value as Record<string, unknown>;
      if (rec.type === "base64" && typeof rec.data === "string" && rec.data.startsWith(BLOB_PREFIX)) {
        const nextData = this.hydrateMedia(rec.data, cache, true);
        return nextData !== rec.data ? { ...rec, data: nextData } : rec;
      }
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        const next = this.hydrateMedia(v, cache, false);
        if (next !== v) changed = true;
        out[k] = next;
      }
      return changed ? out : value;
    }
    return value;
  }

  // ---- sessions ----------------------------------------------------------

  getSession(key: string): SessionRecord | null {
    if (this.core.isClosed) return null;
    const row = this.core.db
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
    if (this.core.isClosed) return;
    this.core.db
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
    if (this.core.isClosed) return;
    this.core.db
      .query(
        `UPDATE sessions SET last_used_at = ?,
           requested_model = COALESCE(?, requested_model),
           country = COALESCE(?, country)
         WHERE key = ?`,
      )
      .run(Date.now(), requestedModel ?? null, country ?? null, key);
  }

  setSessionRoute(key: string, routeId: string, country: string | null): void {
    if (this.core.isClosed) return;
    // The route row is authoritative. COALESCE here would keep the old
    // country after a cross-country failover and filter the new affinity out
    // of the next acquisition.
    this.core.db
      .query("UPDATE sessions SET route_id = ?, country = ?, last_used_at = ? WHERE key = ?")
      .run(routeId, country, Date.now(), key);
  }

  // ---- responses ---------------------------------------------------------

  putResponse(r: StoredResponse): void {
    if (this.core.isClosed) return;
    const tx = this.core.db.transaction(() => {
      const compactContext = this.externalizeMedia(r.context, r.expiresAt);
      const compactInput = this.externalizeMedia(r.inputItems, r.expiresAt);
      this.core.db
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
          r.response ? serializeJson(r.response) : null,
          serializeJson(compactContext),
          serializeJson(compactInput),
          serializeJson(r.outputItems),
          r.usage ? serializeJson(r.usage) : null,
          r.expiresAt,
        );
    });
    tx();
  }

  getResponse(id: string): StoredResponse | null {
    if (this.core.isClosed) return null;
    const row = this.core.db.query("SELECT * FROM responses WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!row) return null;
    const blobCache = new Map<string, BlobEntry | null>();
    const rawContext = parseJson<ChatMessage[]>(row.context_json as string | null) ?? [];
    const rawInput = parseJson<unknown[]>(row.input_json as string | null) ?? [];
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
      response: parseJson<Record<string, unknown>>(row.response_json as string | null),
      context: this.hydrateMedia(rawContext, blobCache) as ChatMessage[],
      inputItems: this.hydrateMedia(rawInput, blobCache) as unknown[],
      outputItems: parseJson<unknown[]>(row.output_json as string | null) ?? [],
      usage: parseJson<TokenUsage>(row.usage_json as string | null),
      expiresAt: Number(row.expires_at),
    };
  }

  patchResponse(
    id: string,
    patch: Partial<Pick<StoredResponse, "completedAt" | "status" | "response" | "outputItems" | "usage">>,
  ): void {
    if (this.core.isClosed) return;
    const sets: string[] = [];
    const params: unknown[] = [];
    if ("completedAt" in patch) {
      sets.push("completed_at = ?");
      params.push(patch.completedAt ?? null);
    }
    if ("status" in patch) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if ("response" in patch) {
      sets.push("response_json = ?");
      params.push(patch.response ? serializeJson(patch.response) : null);
    }
    if ("outputItems" in patch) {
      sets.push("output_json = ?");
      params.push(serializeJson(patch.outputItems));
    }
    if ("usage" in patch) {
      sets.push("usage_json = ?");
      params.push(patch.usage ? serializeJson(patch.usage) : null);
    }
    if (sets.length === 0) return;
    params.push(id);
    this.core.db.query(`UPDATE responses SET ${sets.join(", ")} WHERE id = ?`).run(...(params as any[]));
  }

  deleteResponse(id: string): boolean {
    if (this.core.isClosed) return false;
    const result = this.core.db.query("DELETE FROM responses WHERE id = ?").run(id);
    return result.changes > 0;
  }

  /** Mark background responses left non-terminal by a previous process. */
  markInterruptedResponses(now = Date.now()): number {
    if (this.core.isClosed) return 0;
    const completedAt = Math.floor(now / 1000);
    const tx = this.core.db.transaction(() => {
      const rows = this.core.db
        .query("SELECT id, response_json FROM responses WHERE status IN ('queued', 'in_progress')")
        .all() as Array<{ id: string; response_json: string | null }>;
      if (rows.length === 0) return 0;
      const update = this.core.db.query(
        "UPDATE responses SET status = 'failed', completed_at = ?, response_json = ? WHERE id = ?",
      );
      for (const row of rows) {
        const response = parseJson<Record<string, unknown>>(row.response_json) ?? {};
        response.status = "failed";
        response.completed_at = completedAt;
        response.error = {
          code: "gateway_restarted",
          message: "The gateway restarted before this response completed",
        };
        update.run(completedAt, serializeJson(response), row.id);
      }
      return rows.length;
    });
    return tx();
  }

  // ---- conversations -----------------------------------------------------

  ensureConversation(id: string): void {
    if (this.core.isClosed) return;
    const now = Date.now();
    this.core.db
      .query("INSERT OR IGNORE INTO conversations (id, created_at, updated_at) VALUES (?, ?, ?)")
      .run(id, now, now);
  }

  getConversationItems(id: string): unknown[] {
    if (this.core.isClosed) return [];
    const rows = this.core.db
      .query("SELECT item_json FROM conversation_items WHERE conversation_id = ? ORDER BY idx ASC")
      .all(id) as Array<{ item_json: string }>;
    const blobCache = new Map<string, BlobEntry | null>();
    return rows
      .map((r) => parseJson<unknown>(r.item_json))
      .filter((v) => v != null)
      .map((v) => this.hydrateMedia(v, blobCache));
  }

  appendConversationItems(id: string, items: unknown[], ttlMs = 7 * 86_400_000): void {
    if (this.core.isClosed || items.length === 0) return;
    const insert = this.core.db.query(
      "INSERT INTO conversation_items (conversation_id, idx, item_json) VALUES (?, ?, ?)",
    );
    const tx = this.core.db.transaction((entries: unknown[]) => {
      const now = Date.now();
      const expiresAt = now + ttlMs;
      this.core.db
        .query("INSERT OR IGNORE INTO conversations (id, created_at, updated_at) VALUES (?, ?, ?)")
        .run(id, now, now);
      const row = this.core.db
        .query("SELECT COALESCE(MAX(idx), -1) AS max_idx FROM conversation_items WHERE conversation_id = ?")
        .get(id) as { max_idx: number } | null;
      let idx = (row?.max_idx ?? -1) + 1;
      for (const item of entries) {
        const compact = this.externalizeMedia(item, expiresAt);
        insert.run(id, idx++, serializeJson(compact));
      }
      this.core.db.query("UPDATE conversations SET updated_at = ? WHERE id = ?").run(now, id);
    });
    tx(items);
  }
}
