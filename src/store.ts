import type { Database } from "bun:sqlite";
import {
  isStorageFullError,
  StoreDb,
  type CleanupCounts,
  type CleanupOptions,
  type StorageErrorHandler,
} from "./store/db.ts";
import { EgressStore, type QuotaRecord, type RouteStateRecord } from "./store/egress.ts";
import { ResponseStore, type SessionRecord, type StoredResponse } from "./store/responses.ts";
import { TelemetryStore, type RequestLogEntry } from "./store/telemetry.ts";

export {
  isStorageFullError,
  StoreDb,
  type CleanupCounts,
  type CleanupOptions,
  type StorageErrorHandler,
} from "./store/db.ts";
export { EgressStore, type QuotaRecord, type RouteStateRecord } from "./store/egress.ts";
export { ResponseStore, type SessionRecord, type StoredResponse } from "./store/responses.ts";
export { TelemetryStore, type RequestLogEntry } from "./store/telemetry.ts";

export class Store {
  readonly core: StoreDb;
  readonly db: Database;
  readonly responses: ResponseStore;
  readonly egress: EgressStore;
  readonly telemetry: TelemetryStore;

  constructor(path: string, onStorageError?: StorageErrorHandler) {
    this.core = new StoreDb(path, onStorageError);
    this.db = this.core.db;
    this.responses = new ResponseStore(this.core);
    this.egress = new EgressStore(this.core);
    this.telemetry = new TelemetryStore(this.core);
  }

  get isClosed(): boolean {
    return this.core.isClosed;
  }

  get storageWriteFailures(): number {
    return this.core.storageWriteFailures;
  }

  checkpoint(mode: "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE" = "TRUNCATE"): void {
    this.core.checkpoint(mode);
  }

  // ---- sessions ----------------------------------------------------------

  getSession(key: string): SessionRecord | null {
    return this.responses.getSession(key);
  }

  upsertSession(record: SessionRecord): void {
    this.responses.upsertSession(record);
  }

  touchSession(key: string, requestedModel?: string, country?: string): void {
    this.responses.touchSession(key, requestedModel, country);
  }

  setSessionRoute(key: string, routeId: string, country: string | null): void {
    this.responses.setSessionRoute(key, routeId, country);
  }

  // ---- responses ---------------------------------------------------------

  putResponse(r: StoredResponse): void {
    this.responses.putResponse(r);
  }

  getResponse(id: string, tenantId?: string | null): StoredResponse | null {
    return this.responses.getResponse(id, tenantId);
  }

  patchResponse(
    id: string,
    patch: Partial<Pick<StoredResponse, "completedAt" | "status" | "response" | "outputItems" | "usage">>,
  ): void {
    this.responses.patchResponse(id, patch);
  }

  deleteResponse(id: string, tenantId?: string | null): boolean {
    return this.responses.deleteResponse(id, tenantId);
  }

  cleanup(opts: CleanupOptions = {}): CleanupCounts {
    return this.core.cleanup(opts);
  }

  cleanupResponses(now = Date.now()): number {
    return this.core.cleanup({ now }).responses;
  }

  /** Mark background responses left non-terminal by a previous process. */
  markInterruptedResponses(now = Date.now()): number {
    return this.responses.markInterruptedResponses(now);
  }

  // ---- conversations -----------------------------------------------------

  ensureConversation(id: string, tenantId?: string | null): void {
    this.responses.ensureConversation(id, tenantId);
  }

  getConversationItems(id: string, tenantId?: string | null): unknown[] {
    return this.responses.getConversationItems(id, tenantId);
  }

  appendConversationItems(id: string, items: unknown[], ttlMs?: number, tenantId?: string | null): void {
    this.responses.appendConversationItems(id, items, ttlMs, tenantId);
  }

  // ---- affinity ----------------------------------------------------------

  getAffinity(sessionKey: string): { routeId: string; expiresAt: number } | null {
    return this.egress.getAffinity(sessionKey);
  }

  setAffinity(sessionKey: string, routeId: string, ttlMs: number): void {
    this.egress.setAffinity(sessionKey, routeId, ttlMs);
  }

  clearAffinity(sessionKey: string): void {
    this.egress.clearAffinity(sessionKey);
  }

  clearAffinitiesForRoute(routeId: string): number {
    return this.egress.clearAffinitiesForRoute(routeId);
  }

  affinityCounts(): Record<string, number> {
    return this.egress.affinityCounts();
  }

  listAffinities(): Array<{ sessionKey: string; routeId: string; expiresAt: number; lastUsedAt: number }> {
    return this.egress.listAffinities();
  }

  // ---- quotas ------------------------------------------------------------

  getQuota(egressKey: string, day: string): QuotaRecord | null {
    return this.egress.getQuota(egressKey, day);
  }

  incrementQuota(egressKey: string, day: string, tokensIn = 0, tokensOut = 0): void {
    this.egress.incrementQuota(egressKey, day, tokensIn, tokensOut);
  }

  blockQuota(egressKey: string, day: string, until: number): void {
    this.egress.blockQuota(egressKey, day, until);
  }

  unblockQuota(egressKey: string, day: string): void {
    this.egress.unblockQuota(egressKey, day);
  }

  mergeQuota(fromKey: string, toKey: string): void {
    this.egress.mergeQuota(fromKey, toKey);
  }

  quotaRows(day: string): QuotaRecord[] {
    return this.egress.quotaRows(day);
  }

  // ---- route state -------------------------------------------------------

  saveRouteState(r: RouteStateRecord): void {
    this.egress.saveRouteState(r);
  }

  loadRouteStates(): RouteStateRecord[] {
    return this.egress.loadRouteStates();
  }

  // ---- request log / stats ----------------------------------------------

  logRequest(entry: RequestLogEntry): void {
    this.telemetry.logRequest(entry);
  }

  stats(): Record<string, unknown> {
    return this.telemetry.stats();
  }

  recentRequests(limit = 40): Array<Record<string, unknown>> {
    return this.telemetry.recentRequests(limit);
  }

  close(): void {
    this.core.close();
  }
}
