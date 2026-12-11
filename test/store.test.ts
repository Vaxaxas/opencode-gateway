import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";
import { utcDay } from "../src/util/text.ts";

describe("store recovery", () => {
  test("marks background responses interrupted by a restart as failed", () => {
    const store = new Store(":memory:");
    store.putResponse({
      id: "resp_queued",
      sessionKey: "s",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 1,
      completedAt: null,
      status: "queued",
      store: true,
      previousResponseId: null,
      conversationId: null,
      response: { id: "resp_queued", object: "response", status: "queued" },
      context: [],
      inputItems: [],
      outputItems: [],
      usage: null,
      expiresAt: Date.now() + 60_000,
    });

    expect(store.markInterruptedResponses()).toBe(1);
    const stored = store.getResponse("resp_queued")!;
    expect(stored.status).toBe("failed");
    expect((stored.response as any).status).toBe("failed");
    expect((stored.response as any).error.code).toBe("gateway_restarted");
    store.close();
  });

  test("cleanup purges expired rows across all tables while keeping active state", () => {
    const store = new Store(":memory:");
    const now = Date.now();
    const oldTs = now - 20 * 86_400_000;
    const recentTs = now - 1_000;

    // Expired vs active response + affinity
    store.putResponse({
      id: "resp_old",
      sessionKey: "s-keep",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 1,
      completedAt: 1,
      status: "completed",
      store: true,
      previousResponseId: null,
      conversationId: null,
      response: { id: "resp_old" },
      context: [],
      inputItems: [],
      outputItems: [],
      usage: null,
      expiresAt: now - 1000,
    });
    store.putResponse({
      id: "resp_new",
      sessionKey: "s-keep",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 2,
      completedAt: 2,
      status: "completed",
      store: true,
      previousResponseId: null,
      conversationId: null,
      response: { id: "resp_new" },
      context: [],
      inputItems: [],
      outputItems: [],
      usage: null,
      expiresAt: now + 60_000,
    });

    store.setAffinity("s-expired", "r1", -1000);
    store.setAffinity("s-keep", "r1", 60_000);

    // Old vs recent session
    store.upsertSession({
      key: "s-orphan-old",
      upstreamSessionId: "ses_1",
      projectId: "proj",
      createdAt: oldTs,
      lastUsedAt: oldTs,
      requestedModel: "m",
      country: null,
      routeId: null,
    });
    store.upsertSession({
      key: "s-keep",
      upstreamSessionId: "ses_2",
      projectId: "proj",
      createdAt: oldTs,
      lastUsedAt: oldTs,
      requestedModel: "m",
      country: null,
      routeId: "r1",
    });

    // Old vs recent conversation + items
    store.appendConversationItems("conv-old", [{ type: "message", text: "old" }]);
    store.appendConversationItems("conv-new", [{ type: "message", text: "new" }]);
    (store as any).db.query("UPDATE conversations SET updated_at = ? WHERE id = ?").run(oldTs, "conv-old");

    // Old vs recent request_log
    (store as any).db
      .query("INSERT INTO request_log (at, endpoint, status) VALUES (?, 'responses', 200)")
      .run(oldTs);
    (store as any).db
      .query("INSERT INTO request_log (at, endpoint, status) VALUES (?, 'responses', 200)")
      .run(recentTs);

    // Old vs today quota
    const oldDay = utcDay(now - 45 * 86_400_000);
    const today = utcDay(now);
    store.incrementQuota("v4:1.1.1.1", oldDay);
    store.incrementQuota("v4:1.1.1.1", today);

    const removed = store.cleanup({ now });
    expect(removed.responses).toBe(1);
    expect(removed.affinities).toBe(1);
    expect(removed.requestLogs).toBe(1);
    expect(removed.sessions).toBe(1);
    expect(removed.conversations).toBe(1);
    expect(removed.quotas).toBe(1);

    expect(store.getResponse("resp_new")).not.toBeNull();
    expect(store.getSession("s-keep")).not.toBeNull();
    expect(store.getSession("s-orphan-old")).toBeNull();
    expect(store.getConversationItems("conv-old")).toEqual([]);
    expect(store.getConversationItems("conv-new").length).toBe(1);
    expect(store.getQuota("v4:1.1.1.1", oldDay)).toBeNull();
    expect(store.getQuota("v4:1.1.1.1", today)).not.toBeNull();
    store.close();
  });
});
