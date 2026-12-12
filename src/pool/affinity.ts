import type { Store } from "../store.ts";
import type { Assignment, Route } from "./types.ts";

export interface EvictionConfig {
  isolationMode: "balanced" | "strict";
  sessionIdleEvictMs: number;
}

export class AffinityManager {
  private assignments = new Map<string, Assignment>();
  private activeSessions = new Map<string, number>();

  constructor(private readonly store: Store) {}

  loadFromStore(routes: Route[], isQuotaBlocked: (route: Route) => boolean): void {
    const byId = new Map(routes.map((r) => [r.id, r]));
    for (const a of this.store.listAffinities()) {
      const target = byId.get(a.routeId);
      if (!target || isQuotaBlocked(target)) {
        // Drop affinities pointing to removed or already-blocked routes so
        // restart state starts clean and routes are not artificially pinned.
        this.store.clearAffinity(a.sessionKey);
        continue;
      }
      this.assignments.set(a.sessionKey, {
        routeId: a.routeId,
        expiresAt: a.expiresAt,
        lastUsedAt: a.lastUsedAt,
      });
    }
  }

  pruneInvalid(routes: Route[], isQuotaBlocked: (route: Route) => boolean): void {
    const byId = new Map(routes.map((r) => [r.id, r]));
    for (const [key, assignment] of this.assignments) {
      const target = byId.get(assignment.routeId);
      if (!target || isQuotaBlocked(target)) {
        this.assignments.delete(key);
        this.store.clearAffinity(key);
      }
    }
  }

  get(sessionKey: string): { routeId: string; expiresAt: number } | null {
    return this.assignments.get(sessionKey) ?? this.store.getAffinity(sessionKey);
  }

  expire(now = Date.now()): void {
    for (const [key, value] of this.assignments) {
      if (value.expiresAt <= now) this.assignments.delete(key);
    }
  }

  sessionCountFor(route: Route, excludeSession?: string, now = Date.now()): number {
    let count = 0;
    for (const [key, a] of this.assignments) {
      if (key === excludeSession) continue;
      if (a.routeId === route.id && a.expiresAt > now) count++;
    }
    return count;
  }

  sessionsOnSameIp(route: Route, routes: Route[], excludeSession?: string, now = Date.now()): number {
    if (!route.egressKey) return 0;
    let count = 0;
    const routeById = new Map(routes.map((r) => [r.id, r]));
    for (const [key, a] of this.assignments) {
      if (key === excludeSession) continue;
      if (a.expiresAt <= now) continue;
      const r = routeById.get(a.routeId);
      if (r?.egressKey === route.egressKey) count++;
    }
    return count;
  }

  findEvictableVictim(
    route: Route,
    routes: Route[],
    excludeSession: string,
    matchSameIp: boolean,
    cfg: EvictionConfig,
    now = Date.now(),
  ): { sessionKey: string; idleMs: number } | null {
    if (cfg.isolationMode !== "balanced" || cfg.sessionIdleEvictMs < 0) return null;

    const targetIds = new Set<string>([route.id]);
    if (matchSameIp && route.egressKey) {
      for (const r of routes) {
        if (r.egressKey === route.egressKey) targetIds.add(r.id);
      }
    }

    let victim: { sessionKey: string; idleMs: number } | null = null;
    for (const [key, assignment] of this.assignments) {
      if (key === excludeSession) continue;
      if (assignment.expiresAt <= now) continue;
      if (!targetIds.has(assignment.routeId)) continue;
      if ((this.activeSessions.get(key) ?? 0) > 0) continue;
      const idleMs = Math.max(0, now - assignment.lastUsedAt);
      if (idleMs < cfg.sessionIdleEvictMs) continue;
      if (!victim || idleMs > victim.idleMs) {
        victim = { sessionKey: key, idleMs };
      }
    }
    return victim;
  }

  reserveSession(sessionKey: string, route: Route, ttlMs: number, now = Date.now()): string | null {
    this.activeSessions.set(sessionKey, (this.activeSessions.get(sessionKey) ?? 0) + 1);
    const existing = this.assignments.get(sessionKey);
    const expiresAt = now + ttlMs;
    this.assignments.set(sessionKey, { routeId: route.id, expiresAt, lastUsedAt: now });
    this.store.setAffinity(sessionKey, route.id, ttlMs);
    this.store.setSessionRoute(sessionKey, route.id, route.country);
    return existing && existing.routeId !== route.id ? existing.routeId : null;
  }

  releaseSession(sessionKey: string): void {
    const nextCount = (this.activeSessions.get(sessionKey) ?? 0) - 1;
    if (nextCount > 0) this.activeSessions.set(sessionKey, nextCount);
    else this.activeSessions.delete(sessionKey);
  }

  clearSession(sessionKey: string): void {
    this.assignments.delete(sessionKey);
    this.store.clearAffinity(sessionKey);
  }

  clearEgress(route: Route, routes: Route[]): void {
    const ids = new Set<string>([route.id]);
    if (route.egressKey) {
      for (const r of routes) {
        if (r.egressKey === route.egressKey) ids.add(r.id);
      }
    }
    for (const [key, assignment] of this.assignments) {
      if (ids.has(assignment.routeId)) {
        this.assignments.delete(key);
      }
    }
    for (const id of ids) {
      this.store.clearAffinitiesForRoute(id);
    }
  }
}
