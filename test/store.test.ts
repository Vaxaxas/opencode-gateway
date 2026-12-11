import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";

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
});
