import { createHash } from "node:crypto";
import { parseDataUrl } from "../translate/common.ts";
import type { ChatMessage, TokenUsage } from "../upstream/types.ts";
import { parseJson, serializeJson, type StoreDb } from "./db.ts";

export interface StoredResponse {
  id: string;
  sessionKey: string;
  tenantId?: string | null;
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
  /**
   * Local/legacy session identifier retained for SQLite schema compatibility;
   * actual wire `x-opencode-session` headers are minted per egress scope in
   * `UpstreamRunner` from `(sessionKey, egressScope, createdAt)`.
   */
  upstreamSessionId: string;
  projectId: string;
  createdAt: number;
  lastUsedAt: number;
  requestedModel: string | null;
  country: string | null;
  routeId: string | null;
}

const BLOB_PREFIX = "gwblob:";
const BLOB_HASH_RE = /^gwblob:([0-9a-f]{64})$/;
const STORED_BLOB_REF_RE = /"\$gwblob":"gwblob:([0-9a-f]{64})"/g;
const LEGACY_MEDIA_REF_RE = /(?:"url"|"image_url"|"file_data"|"data"):"gwblob:([0-9a-f]{64})"/g;

interface BlobEntry {
  mime: string;
  data: string;
}

interface BlobRef {
  $gwblob: string;
  kind: "data_url" | "base64";
}

interface LiteralRef {
  $gwlit: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isBlobRef(value: unknown): value is BlobRef {
  return (
    isPlainObject(value) &&
    typeof value.$gwblob === "string" &&
    BLOB_HASH_RE.test(value.$gwblob) &&
    (value.kind === "data_url" || value.kind === "base64")
  );
}

function isLiteralRef(value: unknown): value is LiteralRef {
  return isPlainObject(value) && typeof value.$gwlit === "string";
}

function stripInternalKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = stripInternalKeys(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (!isPlainObject(value)) return value;
  let changed = "$gwblob" in value || "$gwlit" in value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "$gwblob" || k === "$gwlit") continue;
    const next = stripInternalKeys(v);
    if (next !== v) changed = true;
    out[k] = next;
  }
  return changed ? out : value;
}

function conversationStorageKey(id: string, tenantId?: string | null): string {
  return tenantId ? `${tenantId}:${id}` : id;
}

function expiredPlaceholder(partType: unknown): Record<string, unknown> {
  const type = partType === "input_image" || partType === "input_file" ? "input_text" : "text";
  return { type, text: "[previous image expired]" };
}

const MAX_FALLBACK_SESSIONS = 512;

export class ResponseStore {
  /** In-memory session fallback used only when SQLite writes fail with SQLITE_FULL/IOERR. */
  private readonly fallbackSessions = new Map<string, SessionRecord>();

  constructor(private readonly core: StoreDb) {}

  private rememberFallbackSession(record: SessionRecord): void {
    if (this.fallbackSessions.has(record.key)) this.fallbackSessions.delete(record.key);
    this.fallbackSessions.set(record.key, { ...record });
    if (this.fallbackSessions.size > MAX_FALLBACK_SESSIONS) {
      const oldest = this.fallbackSessions.keys().next().value;
      if (oldest !== undefined) this.fallbackSessions.delete(oldest);
    }
  }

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

  private externalizeDataUrlField(value: unknown, expiresAt: number): unknown {
    if (typeof value === "string") {
      if (BLOB_HASH_RE.test(value)) {
        // Escape untrusted literal `gwblob:<sha256>` strings so hydration returns
        // the literal string verbatim without resolving a cached blob, while
        // still allowing legacy rows written prior to structured refs to hydrate.
        return { $gwlit: value } satisfies LiteralRef;
      }
      const parsed = parseDataUrl(value);
      if (!parsed || !parsed.mime.startsWith("image/") || !parsed.isBase64 || !parsed.payload.trim()) {
        return value;
      }
      const ref = this.upsertBlob(parsed.mime.toLowerCase(), parsed.payload.trim(), expiresAt);
      return { $gwblob: ref, kind: "data_url" } satisfies BlobRef;
    }
    return stripInternalKeys(value);
  }

  private externalizeBase64Field(value: unknown, mime: unknown, expiresAt: number): unknown {
    if (typeof value === "string") {
      if (BLOB_HASH_RE.test(value)) {
        return { $gwlit: value } satisfies LiteralRef;
      }
      if (
        typeof mime === "string" &&
        mime.trim().toLowerCase().startsWith("image/") &&
        value.trim().length > 0
      ) {
        const ref = this.upsertBlob(mime.trim().toLowerCase(), value.trim(), expiresAt);
        return { $gwblob: ref, kind: "base64" } satisfies BlobRef;
      }
      return value;
    }
    return stripInternalKeys(value);
  }

  /**
   * Externalize inline base64 images strictly on known media fields rather than
   * scanning arbitrary text strings. Internal `$gwblob`/`$gwlit` keys are only
   * stripped inside media fields so unrelated client objects are never mutated.
   */
  private externalizeMedia(value: unknown, expiresAt: number): unknown {
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const next = this.externalizeMedia(item, expiresAt);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : value;
    }
    if (!isPlainObject(value)) return value;

    const rec = value;

    if (rec.type === "image_url" || rec.type === "input_image") {
      if (typeof rec.image_url === "string") {
        const nextUrl = this.externalizeDataUrlField(rec.image_url, expiresAt);
        return nextUrl !== rec.image_url ? { ...rec, image_url: nextUrl } : rec;
      }
      if (isPlainObject(rec.image_url)) {
        const cleaned =
          "$gwblob" in rec.image_url || "$gwlit" in rec.image_url
            ? (stripInternalKeys(rec.image_url) as Record<string, unknown>)
            : rec.image_url;
        if ("url" in cleaned) {
          const nextUrl = this.externalizeDataUrlField(cleaned.url, expiresAt);
          if (nextUrl !== cleaned.url || cleaned !== rec.image_url) {
            return { ...rec, image_url: { ...cleaned, url: nextUrl } };
          }
          return rec;
        }
        return cleaned !== rec.image_url ? { ...rec, image_url: cleaned } : rec;
      }
      return rec;
    }

    if (rec.type === "input_file" || rec.type === "file") {
      if (rec.file_data !== undefined) {
        const nextData = this.externalizeDataUrlField(rec.file_data, expiresAt);
        return nextData !== rec.file_data ? { ...rec, file_data: nextData } : rec;
      }
      return rec;
    }

    if (rec.type === "image") {
      if (isPlainObject(rec.source)) {
        const src =
          "$gwblob" in rec.source || "$gwlit" in rec.source
            ? (stripInternalKeys(rec.source) as Record<string, unknown>)
            : rec.source;
        if (src.type === "base64" && src.data !== undefined) {
          const nextData = this.externalizeBase64Field(src.data, src.media_type, expiresAt);
          if (nextData !== src.data || src !== rec.source) {
            return { ...rec, source: { ...src, data: nextData } };
          }
          return rec;
        }
        if (src.type === "url" && src.url !== undefined) {
          const nextUrl = this.externalizeDataUrlField(src.url, expiresAt);
          if (nextUrl !== src.url || src !== rec.source) {
            return { ...rec, source: { ...src, url: nextUrl } };
          }
          return rec;
        }
        return src !== rec.source ? { ...rec, source: src } : rec;
      }
      if (rec.data !== undefined) {
        const nextData = this.externalizeBase64Field(rec.data, rec.mimeType, expiresAt);
        return nextData !== rec.data ? { ...rec, data: nextData } : rec;
      }
      return rec;
    }

    if (rec.type === "base64" && rec.data !== undefined) {
      const nextData = this.externalizeBase64Field(rec.data, rec.media_type, expiresAt);
      return nextData !== rec.data ? { ...rec, data: nextData } : rec;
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

  private loadBlob(sha256: string, cache: Map<string, BlobEntry | null>): BlobEntry | null {
    if (cache.has(sha256)) return cache.get(sha256) ?? null;
    const row = this.core.db
      .query("SELECT mime, data FROM media_blobs WHERE sha256 = ?")
      .get(sha256) as { mime: string; data: string } | null;
    const entry = row ? { mime: row.mime, data: row.data } : null;
    cache.set(sha256, entry);
    return entry;
  }

  private resolveMediaField(
    field: unknown,
    cache: Map<string, BlobEntry | null>,
    defaultKind: "data_url" | "base64",
  ): { found: boolean; value: unknown; missing: boolean } {
    if (isLiteralRef(field)) {
      return { found: true, value: field.$gwlit, missing: false };
    }
    if (isBlobRef(field)) {
      const sha256 = field.$gwblob.slice(BLOB_PREFIX.length);
      const blob = this.loadBlob(sha256, cache);
      if (!blob) return { found: true, value: null, missing: true };
      const rawBase64 = field.kind === "base64";
      return {
        found: true,
        value: rawBase64 ? blob.data : `data:${blob.mime};base64,${blob.data}`,
        missing: false,
      };
    }
    if (typeof field === "string") {
      const legacy = BLOB_HASH_RE.exec(field);
      if (!legacy) return { found: false, value: field, missing: false };
      const blob = this.loadBlob(legacy[1]!, cache);
      if (!blob) return { found: true, value: null, missing: true };
      return {
        found: true,
        value: defaultKind === "base64" ? blob.data : `data:${blob.mime};base64,${blob.data}`,
        missing: false,
      };
    }
    return { found: false, value: field, missing: false };
  }

  private hydrateMedia(value: unknown, cache: Map<string, BlobEntry | null>): unknown {
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const next = this.hydrateMedia(item, cache);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : value;
    }
    if (!isPlainObject(value)) return value;

    const rec = value;
    if (rec.type === "image_url" || rec.type === "input_image") {
      if (isLiteralRef(rec.image_url) || isBlobRef(rec.image_url) || typeof rec.image_url === "string") {
        const res = this.resolveMediaField(rec.image_url, cache, "data_url");
        if (res.missing) return expiredPlaceholder(rec.type);
        if (res.found) return { ...rec, image_url: res.value };
        return rec;
      }
      if (isPlainObject(rec.image_url)) {
        const res = this.resolveMediaField(rec.image_url.url, cache, "data_url");
        if (res.missing) return expiredPlaceholder(rec.type);
        if (res.found) return { ...rec, image_url: { ...rec.image_url, url: res.value } };
      }
      return rec;
    }

    if (rec.type === "input_file" || rec.type === "file") {
      const res = this.resolveMediaField(rec.file_data, cache, "data_url");
      if (res.missing) return expiredPlaceholder(rec.type);
      if (res.found) return { ...rec, file_data: res.value };
      return rec;
    }

    if (rec.type === "image") {
      if (isPlainObject(rec.source)) {
        if (rec.source.type === "base64") {
          const res = this.resolveMediaField(rec.source.data, cache, "base64");
          if (res.missing) return expiredPlaceholder(rec.type);
          if (res.found) return { ...rec, source: { ...rec.source, data: res.value } };
        } else if (rec.source.type === "url") {
          const res = this.resolveMediaField(rec.source.url, cache, "data_url");
          if (res.missing) return expiredPlaceholder(rec.type);
          if (res.found) return { ...rec, source: { ...rec.source, url: res.value } };
        }
      } else if (rec.data !== undefined) {
        const res = this.resolveMediaField(rec.data, cache, "base64");
        if (res.missing) return expiredPlaceholder(rec.type);
        if (res.found) return { ...rec, data: res.value };
      }
      return rec;
    }

    if (rec.type === "base64") {
      const res = this.resolveMediaField(rec.data, cache, "base64");
      if (res.missing) return expiredPlaceholder(rec.type);
      if (res.found) return { ...rec, data: res.value };
      return rec;
    }

    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      const next = this.hydrateMedia(v, cache);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }

  private extendReferencedBlobs(rawJsons: string[], expiresAt: number): void {
    const hashes = new Set<string>();
    for (const raw of rawJsons) {
      if (!raw.includes(BLOB_PREFIX)) continue;
      for (const re of [STORED_BLOB_REF_RE, LEGACY_MEDIA_REF_RE]) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(raw)) !== null) {
          hashes.add(m[1]!);
        }
      }
    }
    if (hashes.size === 0) return;
    const stmt = this.core.db.query(
      "UPDATE media_blobs SET expires_at = MAX(expires_at, ?) WHERE sha256 = ?",
    );
    for (const hash of hashes) {
      stmt.run(expiresAt, hash);
    }
  }

  // ---- sessions ----------------------------------------------------------

  getSession(key: string): SessionRecord | null {
    if (this.core.isClosed) return null;
    // Any entry in fallbackSessions represents an in-memory write made after a
    // SQLITE_FULL/IOERR failure and is strictly newer than the on-disk row.
    const cached = this.fallbackSessions.get(key);
    if (cached) return { ...cached };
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
    const ok = this.core.runBestEffort("upsertSession", false, () => {
      this.core.db
        .query(
          `INSERT INTO sessions
             (key, upstream_session_id, project_id, created_at, last_used_at, requested_model, country, route_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             project_id = excluded.project_id,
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
      return true;
    });
    if (ok) {
      this.fallbackSessions.delete(record.key);
    } else if (!this.core.isClosed) {
      this.rememberFallbackSession(record);
    }
  }

  touchSession(key: string, requestedModel?: string, country?: string): void {
    const now = Date.now();
    const ok = this.core.runBestEffort("touchSession", false, () => {
      this.core.db
        .query(
          `UPDATE sessions SET last_used_at = ?,
             requested_model = COALESCE(?, requested_model),
             country = COALESCE(?, country)
           WHERE key = ?`,
        )
        .run(now, requestedModel ?? null, country ?? null, key);
      return true;
    });
    const cached = this.fallbackSessions.get(key);
    if (cached) {
      cached.lastUsedAt = now;
      if (requestedModel !== undefined) cached.requestedModel = requestedModel;
      if (country !== undefined) cached.country = country;
    } else if (!ok && !this.core.isClosed) {
      const existing = this.getSession(key);
      if (existing) {
        existing.lastUsedAt = now;
        if (requestedModel !== undefined) existing.requestedModel = requestedModel;
        if (country !== undefined) existing.country = country;
        this.rememberFallbackSession(existing);
      }
    }
  }

  setSessionRoute(key: string, routeId: string, country: string | null): void {
    const now = Date.now();
    // The route row is authoritative. COALESCE here would keep the old
    // country after a cross-country failover and filter the new affinity out
    // of the next acquisition.
    const ok = this.core.runBestEffort("setSessionRoute", false, () => {
      this.core.db
        .query("UPDATE sessions SET route_id = ?, country = ?, last_used_at = ? WHERE key = ?")
        .run(routeId, country, now, key);
      return true;
    });
    const cached = this.fallbackSessions.get(key);
    if (cached) {
      cached.routeId = routeId;
      cached.country = country;
      cached.lastUsedAt = now;
    } else if (!ok && !this.core.isClosed) {
      const existing = this.getSession(key);
      if (existing) {
        existing.routeId = routeId;
        existing.country = country;
        existing.lastUsedAt = now;
        this.rememberFallbackSession(existing);
      }
    }
  }

  // ---- responses ---------------------------------------------------------

  putResponse(r: StoredResponse): void {
    this.core.runBestEffort("putResponse", undefined, () => {
      const tx = this.core.db.transaction(() => {
        const compactContext = this.externalizeMedia(r.context, r.expiresAt);
        const compactInput = this.externalizeMedia(r.inputItems, r.expiresAt);
        this.core.db
          .query(
            `INSERT INTO responses
               (id, session_key, tenant_id, requested_model, upstream_model, created_at, completed_at, status,
                store, previous_response_id, conversation_id, response_json, context_json,
                input_json, output_json, usage_json, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               tenant_id = COALESCE(excluded.tenant_id, responses.tenant_id),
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
            r.tenantId ?? null,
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
    });
  }

  getResponse(id: string, tenantId?: string | null): StoredResponse | null {
    if (this.core.isClosed) return null;
    const now = Date.now();
    const row = this.core.db
      .query("SELECT * FROM responses WHERE id = ? AND expires_at > ?")
      .get(id, now) as Record<string, unknown> | null;
    if (!row) return null;
    let storedTenant = row.tenant_id == null ? null : String(row.tenant_id);
    if (tenantId) {
      if (storedTenant === null) {
        // Legacy pre-migration row: claim ownership on first multi-tenant access
        // so subsequent tenants cannot read or delete it.
        const claimed = this.core.runBestEffort("claimLegacyResponse", null, () =>
          this.core.db
            .query("UPDATE responses SET tenant_id = ? WHERE id = ? AND tenant_id IS NULL")
            .run(tenantId, id),
        );
        if (!claimed) return null;
        if (claimed.changes > 0) {
          storedTenant = tenantId;
        } else {
          const refreshed = this.core.db
            .query("SELECT tenant_id FROM responses WHERE id = ?")
            .get(id) as { tenant_id: string | null } | null;
          storedTenant = refreshed?.tenant_id ?? null;
          if (storedTenant !== tenantId) return null;
        }
      } else if (storedTenant !== tenantId) {
        return null;
      }
    }
    const blobCache = new Map<string, BlobEntry | null>();
    const rawContext = parseJson<ChatMessage[]>(row.context_json as string | null) ?? [];
    const rawInput = parseJson<unknown[]>(row.input_json as string | null) ?? [];
    return {
      id: String(row.id),
      sessionKey: String(row.session_key),
      tenantId: storedTenant,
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
    this.core.runBestEffort("patchResponse", undefined, () => {
      this.core.db.query(`UPDATE responses SET ${sets.join(", ")} WHERE id = ?`).run(...(params as any[]));
    });
  }

  deleteResponse(id: string, tenantId?: string | null): boolean {
    return this.core.runBestEffort("deleteResponse", false, () => {
      const result = tenantId
        ? this.core.db.query("DELETE FROM responses WHERE id = ? AND (tenant_id IS NULL OR tenant_id = ?)").run(id, tenantId)
        : this.core.db.query("DELETE FROM responses WHERE id = ?").run(id);
      return result.changes > 0;
    });
  }

  /** Mark background responses left non-terminal by a previous process. */
  markInterruptedResponses(now = Date.now()): number {
    return this.core.runBestEffort("markInterruptedResponses", 0, () => {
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
    });
  }

  // ---- conversations -----------------------------------------------------

  private claimLegacyConversation(id: string, tenantId: string): void {
    this.core.runBestEffort("claimLegacyConversation", undefined, () => {
      const scoped = conversationStorageKey(id, tenantId);
      const hasScoped = this.core.db
        .query("SELECT 1 FROM conversations WHERE id = ?")
        .get(scoped);
      if (hasScoped) return;
      const tx = this.core.db.transaction(() => {
        const legacy = this.core.db
          .query("SELECT 1 FROM conversations WHERE id = ? AND tenant_id IS NULL")
          .get(id);
        if (!legacy) return;
        const moved = this.core.db
          .query("UPDATE conversations SET id = ?, tenant_id = ? WHERE id = ? AND tenant_id IS NULL")
          .run(scoped, tenantId, id);
        if (moved.changes > 0) {
          this.core.db
            .query("UPDATE conversation_items SET conversation_id = ? WHERE conversation_id = ?")
            .run(scoped, id);
        }
      });
      tx();
    });
  }

  ensureConversation(id: string, tenantId?: string | null): void {
    if (this.core.isClosed) return;
    if (tenantId) this.claimLegacyConversation(id, tenantId);
    const now = Date.now();
    const key = conversationStorageKey(id, tenantId);
    this.core.runBestEffort("ensureConversation", undefined, () => {
      this.core.db
        .query("INSERT OR IGNORE INTO conversations (id, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run(key, tenantId ?? null, now, now);
    });
  }

  getConversationItems(id: string, tenantId?: string | null): unknown[] {
    if (this.core.isClosed) return [];
    if (tenantId) this.claimLegacyConversation(id, tenantId);
    const key = conversationStorageKey(id, tenantId);
    const rows = this.core.db
      .query("SELECT item_json FROM conversation_items WHERE conversation_id = ? ORDER BY idx ASC")
      .all(key) as Array<{ item_json: string }>;
    const blobCache = new Map<string, BlobEntry | null>();
    return rows
      .map((r) => parseJson<unknown>(r.item_json))
      .filter((v) => v != null)
      .map((v) => this.hydrateMedia(v, blobCache));
  }

  appendConversationItems(id: string, items: unknown[], ttlMs = 7 * 86_400_000, tenantId?: string | null): void {
    if (this.core.isClosed || items.length === 0) return;
    if (tenantId) this.claimLegacyConversation(id, tenantId);
    const key = conversationStorageKey(id, tenantId);
    this.core.runBestEffort("appendConversationItems", undefined, () => {
      const insert = this.core.db.query(
        "INSERT INTO conversation_items (conversation_id, idx, item_json) VALUES (?, ?, ?)",
      );
      const tx = this.core.db.transaction((entries: unknown[]) => {
        const now = Date.now();
        const expiresAt = now + ttlMs;
        this.core.db
          .query("INSERT OR IGNORE INTO conversations (id, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?)")
          .run(key, tenantId ?? null, now, now);
        // Keep previously stored media blobs alive as long as the conversation stays active.
        const existing = this.core.db
          .query("SELECT item_json FROM conversation_items WHERE conversation_id = ?")
          .all(key) as Array<{ item_json: string }>;
        if (existing.length > 0) {
          this.extendReferencedBlobs(
            existing.map((r) => r.item_json),
            expiresAt,
          );
        }
        const row = this.core.db
          .query("SELECT COALESCE(MAX(idx), -1) AS max_idx FROM conversation_items WHERE conversation_id = ?")
          .get(key) as { max_idx: number } | null;
        let idx = (row?.max_idx ?? -1) + 1;
        for (const item of entries) {
          const compact = this.externalizeMedia(item, expiresAt);
          insert.run(key, idx++, serializeJson(compact));
        }
        this.core.db.query("UPDATE conversations SET updated_at = ? WHERE id = ?").run(now, key);
      });
      tx(items);
    });
  }
}
