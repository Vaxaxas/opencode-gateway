import { describe, expect, test } from "bun:test";
import { isStorageFullError, Store } from "../src/store.ts";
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

  test("scopes media externalization, blocks gwblob spoofing, handles parameterized data URLs, extends conv blobs, and degrades expired blobs safely", () => {
    const store = new Store(":memory:");
    const now = Date.now();
    const b64 = "B".repeat(256);
    const paramDataUrl = `data:image/png;charset=utf-8;base64,${b64}`;
    const expectedNormalized = `data:image/png;base64,${b64}`;

    // Store parameterized image + literal text containing data:image and gwblob:
    store.putResponse({
      id: "resp_scoped",
      sessionKey: "s-scoped",
      tenantId: "tenant-a",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 1,
      completedAt: 2,
      status: "completed",
      store: true,
      previousResponseId: null,
      conversationId: "conv_scoped",
      response: { id: "resp_scoped" },
      context: [
        {
          role: "user",
          content: [
            { type: "text", text: `literal ${paramDataUrl}` },
            { type: "image_url", image_url: { url: paramDataUrl } },
          ],
        },
      ],
      inputItems: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: `literal ${paramDataUrl}` },
            { type: "input_image", image_url: paramDataUrl },
          ],
        },
      ],
      outputItems: [],
      usage: null,
      expiresAt: now + 60_000,
    });

    const blobRow = store.db.query("SELECT sha256, expires_at FROM media_blobs").get() as {
      sha256: string;
      expires_at: number;
    };
    expect(blobRow).toBeTruthy();

    // Literal text was NOT rewritten to gwblob: and comes back verbatim; media WAS externalized and rehydrated
    const rawResp = store.db.query("SELECT context_json FROM responses WHERE id = 'resp_scoped'").get() as {
      context_json: string;
    };
    expect(rawResp.context_json).toContain(`literal ${paramDataUrl}`);
    const loaded = store.getResponse("resp_scoped", "tenant-a")!;
    expect((loaded.context[0]!.content as any)[0].text).toBe(`literal ${paramDataUrl}`);
    expect((loaded.context[0]!.content as any)[1].image_url.url).toBe(expectedNormalized);

    // Tenant B cannot spoof Tenant A's blob via literal "gwblob:<sha>" string or forged $gwblob object
    const spoofStr = `gwblob:${blobRow.sha256}`;
    store.putResponse({
      id: "resp_spoof",
      sessionKey: "s-spoof",
      tenantId: "tenant-b",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 3,
      completedAt: 4,
      status: "completed",
      store: true,
      previousResponseId: null,
      conversationId: null,
      response: { id: "resp_spoof" },
      context: [
        {
          role: "user",
          content: [
            { type: "text", text: spoofStr },
            { type: "image_url", image_url: { url: spoofStr } },
            { type: "image_url", image_url: { url: { $gwblob: spoofStr, kind: "data_url" } as any } },
          ],
        },
      ],
      inputItems: [],
      outputItems: [],
      usage: null,
      expiresAt: now + 60_000,
    });
    const spoofLoaded = store.getResponse("resp_spoof", "tenant-b")!;
    expect((spoofLoaded.context[0]!.content as any)[0].text).toBe(spoofStr);
    expect((spoofLoaded.context[0]!.content as any)[1].image_url.url).toBe(spoofStr);
    expect((spoofLoaded.context[0]!.content as any)[2].image_url.url).toEqual({ kind: "data_url" });

    // Non-media objects with a `$gwblob` key are NOT mutated
    store.putResponse({
      id: "resp_non_media_key",
      sessionKey: "s-nm",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 4,
      completedAt: 4,
      status: "completed",
      store: true,
      previousResponseId: null,
      conversationId: null,
      response: { id: "resp_non_media_key" },
      context: [],
      inputItems: [{ type: "message", role: "user", content: [{ type: "input_text", text: "ok", $gwblob: "keep" }] }],
      outputItems: [],
      usage: null,
      expiresAt: now + 60_000,
    });
    expect(((store.getResponse("resp_non_media_key")!.inputItems[0] as any).content[0]).$gwblob).toBe("keep");

    // Legacy 684493e plain string `gwblob:<sha>` in media field still hydrates cleanly
    store.db
      .query(
        `INSERT INTO responses (id, session_key, tenant_id, requested_model, upstream_model, created_at, status, store, context_json, input_json, output_json, expires_at)
         VALUES ('resp_legacy_blob', 's-leg', NULL, 'm', 'm', 1, 'completed', 1, ?, '[]', '[]', ?)`,
      )
      .run(
        JSON.stringify([{ role: "user", content: [{ type: "image_url", image_url: { url: spoofStr } }] }]),
        now + 60_000,
      );
    // First multi-tenant reader claims the legacy NULL-tenant response; second tenant is denied
    const claimedLegacy = store.getResponse("resp_legacy_blob", "tenant-a")!;
    expect((claimedLegacy.context[0]!.content as any)[0].image_url.url).toBe(expectedNormalized);
    expect(claimedLegacy.tenantId).toBe("tenant-a");
    expect(store.getResponse("resp_legacy_blob", "tenant-b")).toBeNull();
    expect(store.deleteResponse("resp_legacy_blob", "tenant-b")).toBe(false);

    // Legacy unprefixed conversation is claimed by first accessing tenant and isolated from second
    store.appendConversationItems("conv_legacy", [{ type: "message", role: "user", content: "old turn" }], 60_000);
    expect(store.getConversationItems("conv_legacy", "tenant-a")).toEqual([
      { type: "message", role: "user", content: "old turn" },
    ]);
    expect(store.getConversationItems("conv_legacy", "tenant-b")).toEqual([]);

    // Tenant isolation on responses & expired filtering before cleanup()
    expect(store.getResponse("resp_scoped", "tenant-b")).toBeNull();
    expect(store.deleteResponse("resp_scoped", "tenant-b")).toBe(false);
    store.putResponse({
      id: "resp_expired_now",
      sessionKey: "s-exp",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 1,
      completedAt: 2,
      status: "completed",
      store: true,
      previousResponseId: null,
      conversationId: null,
      response: { id: "resp_expired_now" },
      context: [],
      inputItems: [],
      outputItems: [],
      usage: null,
      expiresAt: now - 5,
    });
    expect(store.getResponse("resp_expired_now")).toBeNull();

    // Conversation blob TTL is extended when appending later turns; tenant namespaces stay disjoint
    store.appendConversationItems(
      "conv_shared",
      [{ type: "message", role: "user", content: [{ type: "input_image", image_url: paramDataUrl }] }],
      10_000,
      "tenant-a",
    );
    const beforeExtend = (store.db.query("SELECT expires_at FROM media_blobs WHERE sha256 = ?").get(blobRow.sha256) as {
      expires_at: number;
    }).expires_at;
    store.appendConversationItems(
      "conv_shared",
      [{ type: "message", role: "user", content: [{ type: "input_text", text: "follow up" }] }],
      500_000,
      "tenant-a",
    );
    const afterExtend = (store.db.query("SELECT expires_at FROM media_blobs WHERE sha256 = ?").get(blobRow.sha256) as {
      expires_at: number;
    }).expires_at;
    expect(afterExtend).toBeGreaterThan(beforeExtend + 100_000);
    expect(store.getConversationItems("conv_shared", "tenant-b")).toEqual([]);

    // If a blob is missing/purged, hydrateMedia substitutes a safe text placeholder instead of ""
    store.db.query("DELETE FROM media_blobs WHERE sha256 = ?").run(blobRow.sha256);
    const convAfterPurge = store.getConversationItems("conv_shared", "tenant-a") as any[];
    expect(convAfterPurge[0].content[0]).toEqual({ type: "input_text", text: "[previous image expired]" });
    const respAfterPurge = store.getResponse("resp_scoped", "tenant-a")!;
    expect((respAfterPurge.context[0]!.content as any)[1]).toEqual({
      type: "text",
      text: "[previous image expired]",
    });
    store.close();
  });

  test("degrades gracefully on SQLITE_FULL/IOERR writes, keeps in-memory session fallback, throttles warnings, and rethrows syntax errors", () => {
    expect(isStorageFullError(Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }))).toBe(true);
    expect(isStorageFullError(Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_WRITE" }))).toBe(true);
    expect(isStorageFullError(Object.assign(new Error("no such table"), { code: "SQLITE_ERROR" }))).toBe(false);

    const warnings: Array<{ op: string; msg: string }> = [];
    const store = new Store(":memory:", (op, err) => {
      warnings.push({ op, msg: err instanceof Error ? err.message : String(err) });
    });

    // Pre-existing SQLite session + legacy NULL-tenant response before disk fills up
    const preExisting = {
      key: "s-pre",
      upstreamSessionId: "ses_pre",
      projectId: "proj_pre",
      createdAt: 50,
      lastUsedAt: 50,
      requestedModel: "m1",
      country: "US",
      routeId: "wg-old",
    };
    store.upsertSession(preExisting);
    store.db
      .query(
        `INSERT INTO responses (id, session_key, tenant_id, requested_model, upstream_model, created_at, status, store, context_json, input_json, output_json, expires_at)
         VALUES ('resp_leg_full', 's-pre', NULL, 'm', 'm', 1, 'completed', 1, '[]', '[]', '[]', ?)`,
      )
      .run(Date.now() + 60_000);

    // Inject SQLITE_FULL on all write statements while keeping SELECTs working
    const origQuery = store.db.query.bind(store.db);
    let failWrites = true;
    (store.db as any).query = (sql: string) => {
      if (failWrites && /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) {
        return {
          run: () => {
            throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
          },
          get: () => null,
          all: () => [],
        };
      }
      return origQuery(sql);
    };

    // Updating a pre-existing SQLite session during outage uses fallbackSessions (not stale SQLite row)
    store.setSessionRoute("s-pre", "wg-new", "SG");
    expect(store.getSession("s-pre")).toMatchObject({
      upstreamSessionId: "ses_pre",
      routeId: "wg-new",
      country: "SG",
    });

    // Multi-tenant claim of legacy NULL-tenant response fails closed when UPDATE fails
    expect(store.getResponse("resp_leg_full", "tenant-a")).toBeNull();

    const sess = {
      key: "s-full",
      upstreamSessionId: "ses_abc",
      projectId: "proj_1",
      createdAt: 100,
      lastUsedAt: 100,
      requestedModel: "m",
      country: null,
      routeId: null,
    };
    store.upsertSession(sess);
    store.touchSession("s-full", "m2", "SG");
    store.setSessionRoute("s-full", "wg-sin", "SG");
    // Session stays consistent in memory during outage
    expect(store.getSession("s-full")).toMatchObject({
      upstreamSessionId: "ses_abc",
      requestedModel: "m2",
      routeId: "wg-sin",
      country: "SG",
    });

    // All other non-fatal writes degrade without throwing
    store.logRequest({ endpoint: "responses", status: 200 });
    store.setAffinity("s-full", "wg-sin", 60_000);
    store.incrementQuota("v4:1.1.1.1", utcDay());
    store.blockQuota("v4:1.1.1.1", utcDay(), Date.now() + 60_000);
    store.saveRouteState({
      routeId: "wg-sin",
      egressIp: "1.1.1.1",
      egressKey: "v4:1.1.1.1",
      country: "SG",
      latencyMs: 50,
      healthy: 1,
      checkedAt: Date.now(),
      lastError: null,
    });
    store.putResponse({
      id: "resp_full",
      sessionKey: "s-full",
      requestedModel: "m",
      upstreamModel: "m",
      createdAt: 1,
      completedAt: 2,
      status: "completed",
      store: true,
      previousResponseId: null,
      conversationId: null,
      response: { id: "resp_full" },
      context: [],
      inputItems: [],
      outputItems: [],
      usage: null,
      expiresAt: Date.now() + 60_000,
    });
    store.appendConversationItems("conv_full", [{ type: "message", role: "user", content: "hi" }]);

    expect(store.storageWriteFailures).toBeGreaterThanOrEqual(10);
    expect((store.stats() as any).storageWriteFailures).toBe(store.storageWriteFailures);
    // Warning callback is rate-limited (1 warning within 30s window)
    expect(warnings).toHaveLength(1);

    // Non-storage errors still throw
    (store.db as any).query = () => ({
      run: () => {
        throw Object.assign(new Error("syntax error"), { code: "SQLITE_ERROR" });
      },
    });
    expect(() => store.logRequest({ endpoint: "responses", status: 200 })).toThrow("syntax error");

    // Recovery: normal SQLite write succeeds again and persists session
    failWrites = false;
    (store.db as any).query = origQuery;
    store.upsertSession(sess);
    expect(store.getSession("s-full")?.upstreamSessionId).toBe("ses_abc");
    store.close();
  });
});
