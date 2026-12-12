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

  test("patchResponse updates only patched columns and preserves context/input", () => {
    const store = new Store(":memory:");
    const expiresAt = Date.now() + 60_000;
    store.putResponse({
      id: "resp_patch",
      sessionKey: "s-patch",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 100,
      completedAt: null,
      status: "queued",
      store: true,
      previousResponseId: null,
      conversationId: null,
      response: { id: "resp_patch", status: "queued" },
      context: [{ role: "user", content: "hello" }],
      inputItems: [{ type: "message", role: "user", content: "hello" }],
      outputItems: [],
      usage: null,
      expiresAt,
    });

    store.patchResponse("resp_patch", {
      status: "completed",
      completedAt: 200,
      response: { id: "resp_patch", status: "completed" },
      outputItems: [{ type: "message", content: "hi" }],
      usage: { inputTokens: 3, outputTokens: 2, reasoningTokens: 0, cachedTokens: 0, totalTokens: 5 },
    });

    const loaded = store.getResponse("resp_patch")!;
    expect(loaded.status).toBe("completed");
    expect(loaded.completedAt).toBe(200);
    expect((loaded.response as any).status).toBe("completed");
    expect(loaded.context).toEqual([{ role: "user", content: "hello" }]);
    expect(loaded.inputItems).toEqual([{ type: "message", role: "user", content: "hello" }]);
    expect(loaded.outputItems).toEqual([{ type: "message", content: "hi" }]);
    expect(loaded.usage?.totalTokens).toBe(5);
    store.close();
  });

  test("deduplicates base64 images via media_blobs across responses and conversations", () => {
    const store = new Store(":memory:");
    const expiresAt = Date.now() + 60_000;
    const b64 = "A".repeat(256);
    const dataUrl = `data:image/png;base64,${b64}`;

    store.putResponse({
      id: "resp_img_1",
      sessionKey: "s-img",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 1,
      completedAt: 2,
      status: "completed",
      store: true,
      previousResponseId: null,
      conversationId: "conv_img",
      response: { id: "resp_img_1" },
      context: [{ role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }] }],
      inputItems: [{ type: "input_image", image_url: dataUrl }],
      outputItems: [],
      usage: null,
      expiresAt,
    });

    store.putResponse({
      id: "resp_img_2",
      sessionKey: "s-img",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 3,
      completedAt: 4,
      status: "completed",
      store: true,
      previousResponseId: "resp_img_1",
      conversationId: "conv_img",
      response: { id: "resp_img_2" },
      context: [
        { role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }] },
        { role: "assistant", content: "seen" },
      ],
      inputItems: [{ type: "message", role: "user", content: "again" }],
      outputItems: [],
      usage: null,
      expiresAt,
    });

    store.appendConversationItems(
      "conv_img",
      [{ type: "image", source: { type: "base64", media_type: "image/png", data: b64 } }],
      60_000,
    );

    // Only 1 deduplicated blob row is stored in media_blobs, and raw JSON uses gwblob: ref
    const blobCount = (store.db.query("SELECT COUNT(*) AS n FROM media_blobs").get() as { n: number }).n;
    expect(blobCount).toBe(1);
    const rawRow = store.db.query("SELECT context_json, input_json FROM responses WHERE id = 'resp_img_1'").get() as {
      context_json: string;
      input_json: string;
    };
    expect(rawRow.context_json).toContain("gwblob:");
    expect(rawRow.context_json).not.toContain(b64);
    expect(rawRow.input_json).toContain("gwblob:");

    // Transparently rehydrated on read
    const loaded2 = store.getResponse("resp_img_2")!;
    expect((loaded2.context[0]!.content as any)[0].image_url.url).toBe(dataUrl);
    const convItems = store.getConversationItems("conv_img") as Array<any>;
    expect(convItems[0].source.data).toBe(b64);

    // Cleanup purges expired blobs
    store.cleanup({ now: expiresAt + 1000 });
    const afterCleanup = (store.db.query("SELECT COUNT(*) AS n FROM media_blobs").get() as { n: number }).n;
    expect(afterCleanup).toBe(0);
    store.close();
  });

  test("creates query indexes and guards reads/writes after close()", () => {
    const store = new Store(":memory:");
    const indexes = (
      store.db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(indexes).toContain("idx_affinity_expires_route");
    expect(indexes).toContain("idx_affinity_route");
    expect(indexes).toContain("idx_quotas_day");
    expect(indexes).toContain("idx_responses_status");
    expect(indexes).toContain("idx_sessions_last_used");
    expect(indexes).toContain("idx_conversations_updated");

    expect(store.isClosed).toBe(false);
    store.close();
    expect(store.isClosed).toBe(true);

    // Must not throw after close()
    store.close();
    store.saveRouteState({
      routeId: "r1",
      egressIp: null,
      egressKey: null,
      country: null,
      latencyMs: null,
      healthy: 1,
      checkedAt: 1,
      lastError: null,
    });
    store.incrementQuota("route:r1", utcDay());
    store.logRequest({ endpoint: "responses", status: 200 });
    expect(store.getResponse("x")).toBeNull();
    expect(store.getSession("x")).toBeNull();
    expect(store.getAffinity("x")).toBeNull();
    expect(store.getQuota("x", utcDay())).toBeNull();
    expect(store.recentRequests()).toEqual([]);
  });
});
