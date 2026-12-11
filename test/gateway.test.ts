import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/app.ts";
import type { App } from "../src/app.ts";
import { loadConfig, parseEnvFile, reloadConfig } from "../src/config.ts";
import type { Config } from "../src/config.ts";
import { ModelRegistry } from "../src/models.ts";
import { Logger } from "../src/util/log.ts";
import { startMockUpstream } from "./mock-upstream.ts";

let mock: ReturnType<typeof startMockUpstream>;
let app: App;

function cfgFor(mockUrl: string, modelsUrl: string): Config {
  return {
    ...loadConfig(),
    upstreamBaseUrl: mockUrl,
    upstreamModelsUrl: modelsUrl,
    dbPath: ":memory:",
    proxies: [],
    proxyFile: undefined,
    egressMode: "direct",
    allowDirect: true,
    probeIntervalMs: 0,
    apiKeys: [],
    allowNoAuth: true,
    adminToken: "test-admin",
    defaultModel: "deepseek-v4.1-flash-free",
    modelFallback: true,
    freeModelsOnly: true,
    maxSessionsPerRoute: 100,
    maxConcurrentPerRoute: 8,
    routeRpm: 1000,
    minRequestGapMs: 0,
    logLevel: "none",
  };
}

async function post(path: string, body: unknown): Promise<Response> {
  return app.fetch(
    new Request(`http://local${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: JSON.stringify(body),
    }),
  );
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await Bun.sleep(10);
  }
  if (lastErr) throw lastErr;
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function parseSse(text: string): Array<Record<string, any>> {
  return text
    .split("\n\n")
    .map((block) =>
      block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n"),
    )
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data) as Record<string, any>);
}

beforeAll(async () => {
  mock = startMockUpstream();
  app = createApp(cfgFor(mock.url, mock.modelsUrl));
  await app.ctx.registry.refresh();
});

afterAll(() => {
  app?.close();
  mock?.stop();
});

describe("models", () => {
  test("lists free models", async () => {
    const res = await app.fetch(new Request("http://local/v1/models"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.object).toBe("list");
    expect(body.data.some((m: any) => m.id === "deepseek-v4.1-flash-free")).toBe(true);
  });
});

describe("OpenAI Responses", () => {
  test("non-stream text", async () => {
    const res = await post("/v1/responses", {
      model: "deepseek-v4.1-flash-free",
      input: "hello",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    expect(body.output_text).toBe("mock reply");
    expect(body.output[0].type).toBe("message");
    expect(body.usage.input_tokens).toBe(20);
    expect(body.usage.output_tokens).toBe(4);
    expect(body.model).toBe("deepseek-v4.1-flash-free");
  });

  test("stream text events", async () => {
    const res = await post("/v1/responses", {
      model: "deepseek-v4.1-flash-free",
      input: "hello",
      stream: true,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = parseSse(await res.text());
    expect(events[0]?.type).toBe("response.created");
    expect(events.some((e) => e.type === "response.output_text.delta" && e.delta === "mock reply")).toBe(true);
    expect(events.some((e) => e.type === "response.output_text.done")).toBe(true);
    expect(events.at(-1)?.type).toBe("response.completed");
    const added = events.find((e) => e.type === "response.output_item.added" && e.item?.type === "message");
    const completed = events.at(-1)!.response;
    expect(completed.output[0].id).toBe(added!.item.id);
    expect(completed.output_text).toBe("mock reply");
    expect(completed.usage.output_tokens).toBe(4);
  });

  test("previous_response_id carries context", async () => {
    const first = (await (
      await post("/v1/responses", { model: "deepseek-v4.1-flash-free", input: "first" })
    ).json()) as any;
    const second = await post("/v1/responses", {
      model: "deepseek-v4.1-flash-free",
      input: "second",
      previous_response_id: first.id,
    });
    expect(second.status).toBe(200);
    const body = (await second.json()) as any;
    expect(body.previous_response_id).toBe(first.id);
    expect(body.output_text).toBe("mock reply");
  });

  test("function tool call", async () => {
    const res = await post("/v1/responses", {
      model: "deepseek-v4.1-flash-free",
      input: "what is the weather",
      tools: [
        {
          type: "function",
          name: "get_weather",
          description: "Get the weather",
          parameters: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      ],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const call = body.output.find((i: any) => i.type === "function_call");
    expect(call).toBeTruthy();
    expect(call.name).toBe("get_weather");
    expect(JSON.parse(call.arguments).city).toBe("Taipei");
  });

  test("stream function arguments", async () => {
    const res = await post("/v1/responses", {
      model: "deepseek-v4.1-flash-free",
      input: "what is the weather",
      stream: true,
      tools: [{ type: "function", name: "get_weather", parameters: { type: "object" } }],
    });
    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    expect(events.some((e) => e.type === "response.function_call_arguments.delta")).toBe(true);
    expect(events.some((e) => e.type === "response.function_call_arguments.done")).toBe(true);
  });

  test("injected core tools do not leak", async () => {
    const res = await post("/v1/responses", { model: "deepseek-v4.1-flash-free", input: "phantom" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.output.some((i: any) => i.type === "function_call")).toBe(false);
  });

  test("previous_response_id does not replay injected tool calls", async () => {
    const first = (await (
      await post("/v1/responses", { model: "deepseek-v4.1-flash-free", input: "phantom" })
    ).json()) as any;
    const second = await post("/v1/responses", {
      model: "deepseek-v4.1-flash-free",
      input: "after",
      previous_response_id: first.id,
    });
    expect(second.status).toBe(200);
    const sent = mock.bodies.at(-1)!;
    const orphanCalls = (sent.messages as any[]).filter(
      (m) => m.role === "assistant" && (m.tool_calls?.length ?? 0) > 0,
    );
    expect(orphanCalls).toEqual([]);
  });

  test("background response", async () => {
    const res = await post("/v1/responses", {
      model: "deepseek-v4.1-flash-free",
      input: "hello",
      background: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.status).toBe("queued");
    const done = await waitFor(async () => {
      const poll = await app.fetch(new Request(`http://local/v1/responses/${body.id}`));
      expect(poll.status).toBe(200);
      const data = (await poll.json()) as any;
      return data.status === "completed" ? data : null;
    });
    expect(done.id).toBe(body.id);
    expect(done.status).toBe("completed");
    expect(done.output_text).toBe("mock reply");
  });
});

describe("Anthropic Messages", () => {
  test("non-stream text", async () => {
    const res = await post("/v1/messages", {
      model: "claude-sonnet-4-5",
      max_tokens: 128,
      messages: [{ role: "user", content: "hello" }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.type).toBe("message");
    expect(body.role).toBe("assistant");
    expect(body.content[0].type).toBe("text");
    expect(body.content[0].text).toBe("mock reply");
    expect(body.stop_reason).toBe("end_turn");
    expect(body.usage.output_tokens).toBe(4);
    expect(body.model).toBe("claude-sonnet-4-5");
  });

  test("stream text events", async () => {
    const res = await post("/v1/messages", {
      model: "claude-sonnet-4-5",
      max_tokens: 128,
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    });
    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    expect(events[0]?.type).toBe("message_start");
    expect(events.some((e) => e.type === "content_block_delta" && e.delta?.type === "text_delta")).toBe(true);
    expect(events.at(-1)?.type).toBe("message_stop");
  });

  test("tool use", async () => {
    const res = await post("/v1/messages", {
      model: "claude-sonnet-4-5",
      max_tokens: 128,
      messages: [{ role: "user", content: "what is the weather" }],
      tools: [
        {
          name: "get_weather",
          description: "Get the weather",
          input_schema: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      ],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const tool = body.content.find((b: any) => b.type === "tool_use");
    expect(tool).toBeTruthy();
    expect(tool.name).toBe("get_weather");
    expect(tool.input.city).toBe("Taipei");
    expect(body.stop_reason).toBe("tool_use");
  });

  test("count_tokens", async () => {
    const res = await post("/v1/messages/count_tokens", {
      model: "claude-sonnet-4-5",
      max_tokens: 128,
      messages: [{ role: "user", content: "hello world" }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.input_tokens).toBeGreaterThan(0);
  });

  test("stream tool use", async () => {
    const res = await post("/v1/messages", {
      model: "claude-sonnet-4-5",
      max_tokens: 128,
      stream: true,
      messages: [{ role: "user", content: "what is the weather" }],
      tools: [{ name: "get_weather", input_schema: { type: "object" } }],
    });
    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    const start = events.find((e) => e.type === "content_block_start" && e.content_block?.type === "tool_use");
    expect(start).toBeTruthy();
    const delta = events.find((e) => e.type === "content_block_delta" && e.delta?.type === "input_json_delta");
    expect(delta).toBeTruthy();
    expect(JSON.parse(delta!.delta.partial_json).city).toBe("Taipei");
    const messageDelta = events.find((e) => e.type === "message_delta");
    expect(messageDelta?.delta?.stop_reason).toBe("tool_use");
  });
});

describe("quota", () => {
  test("429 is surfaced and the egress is parked", async () => {
    const res = await post("/v1/responses", { model: "quota-free", input: "hello" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
    const body = (await res.json()) as any;
    expect(body.error.message).toContain("Free usage limit");
    const stats = app.ctx.pool.stats() as any;
    const direct = stats.routes.find((r: any) => r.id === "direct");
    expect(direct.blockedUntil).toBeTruthy();
  });
});

describe("strict isolation", () => {
  test("a pinned session can reuse its only slot", async () => {
    const strict = createApp({
      ...cfgFor(mock.url, mock.modelsUrl),
      maxSessionsPerRoute: 1,
      maxConcurrentPerRoute: 1,
      routeRpm: 1000,
      minRequestGapMs: 0,
    });
    await strict.ctx.registry.refresh();
    try {
      const send = () =>
        strict.fetch(
          new Request("http://local/v1/responses", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer test",
              "x-gateway-session": "strict-session",
            },
            body: JSON.stringify({ model: "deepseek-v4.1-flash-free", input: "hello" }),
          }),
        );
      expect((await send()).status).toBe(200);
      expect((await send()).status).toBe(200);
    } finally {
      strict.close();
    }
  });
});

describe("admin console", () => {
  test("serves the HTML console at /admin and /console and protects /admin/logs", async () => {
    for (const p of ["/admin", "/admin/", "/console"]) {
      const res = await app.fetch(new Request(`http://local${p}`));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("opencode-gateway Console");
      expect(html).not.toContain("test-admin");
      const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";
      expect(() => new Function(script)).not.toThrow();
    }

    const unauth = await app.fetch(new Request("http://local/admin/logs"));
    expect(unauth.status).toBe(401);

    const auth = await app.fetch(
      new Request("http://local/admin/logs", { headers: { "x-admin-token": "test-admin" } }),
    );
    expect(auth.status).toBe(200);
    const body = (await auth.json()) as { logs: unknown[] };
    expect(Array.isArray(body.logs)).toBe(true);
  });

  test("streams expose x-gateway-attempts and record token usage in request_log", async () => {
    const isolated = createApp(cfgFor(mock.url, mock.modelsUrl));
    await isolated.ctx.registry.refresh();
    const send = (path: string, body: unknown) =>
      isolated.fetch(
        new Request(`http://local${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: JSON.stringify(body),
        }),
      );
    try {
      const respStream = await send("/v1/responses", {
        model: "deepseek-v4.1-flash-free",
        input: "stream tokens check",
        stream: true,
      });
      expect(respStream.status).toBe(200);
      expect(respStream.headers.get("x-gateway-attempts")).toBe("1");
      await respStream.text();

      const msgStream = await send("/v1/messages", {
        model: "claude-sonnet-4-5",
        max_tokens: 64,
        stream: true,
        messages: [{ role: "user", content: "stream tokens check" }],
      });
      expect(msgStream.status).toBe(200);
      expect(msgStream.headers.get("x-gateway-attempts")).toBe("1");
      await msgStream.text();

      const logs = isolated.ctx.store.recentRequests(5);
      const respLog = logs.find((l) => l.endpoint === "responses.stream");
      const msgLog = logs.find((l) => l.endpoint === "messages.stream");
      expect(Number(respLog?.tokens_in)).toBeGreaterThan(0);
      expect(Number(respLog?.tokens_out)).toBeGreaterThan(0);
      expect(Number(msgLog?.tokens_in)).toBeGreaterThan(0);
      expect(Number(msgLog?.tokens_out)).toBeGreaterThan(0);
    } finally {
      isolated.close();
    }
  });

  test("background responses log tokens and keep cancelled status if aborted in flight", async () => {
    const isolated = createApp(cfgFor(mock.url, mock.modelsUrl));
    await isolated.ctx.registry.refresh();
    const send = (path: string, body: unknown) =>
      isolated.fetch(
        new Request(`http://local${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: JSON.stringify(body),
        }),
      );
    try {
      const res = await send("/v1/responses", {
        model: "deepseek-v4.1-flash-free",
        input: "hello",
        background: true,
      });
      expect(res.status).toBe(200);
      const bgLog = await waitFor(() =>
        isolated.ctx.store.recentRequests(5).find((l) => l.endpoint === "responses.background"),
      );
      expect(Number(bgLog?.tokens_in)).toBeGreaterThan(0);
      expect(Number(bgLog?.tokens_out)).toBeGreaterThan(0);

      const res2 = await send("/v1/responses", {
        model: "deepseek-v4.1-flash-free",
        input: "cancel me",
        background: true,
      });
      const toCancel = (await res2.json()) as any;
      const cancelRes = await isolated.fetch(
        new Request(`http://local/v1/responses/${toCancel.id}/cancel`, { method: "POST" }),
      );
      expect(cancelRes.status).toBe(200);
      await waitFor(() => isolated.ctx.background.size === 0);
      const poll = await isolated.fetch(new Request(`http://local/v1/responses/${toCancel.id}`));
      const finalBody = (await poll.json()) as any;
      expect(finalBody.status).toBe("cancelled");
    } finally {
      isolated.close();
    }
  });

  test("POST /admin/reload updates tunable config fields in /admin/state", async () => {
    const prevRpm = process.env.ROUTE_RPM;
    const prevConcurrent = process.env.MAX_CONCURRENT_PER_ROUTE;
    const prevProxyFile = process.env.PROXY_FILE;
    const prevMode = process.env.EGRESS_MODE;
    const prevDirect = process.env.ALLOW_DIRECT;
    const reloadApp = createApp(cfgFor(mock.url, mock.modelsUrl));
    try {
      process.env.ROUTE_RPM = "42";
      process.env.MAX_CONCURRENT_PER_ROUTE = "5";
      process.env.PROXY_FILE = join(tmpdir(), "nonexistent-proxies-reload.txt");
      process.env.EGRESS_MODE = "direct";
      process.env.ALLOW_DIRECT = "1";

      const reloadRes = await reloadApp.fetch(
        new Request("http://local/admin/reload", {
          method: "POST",
          headers: { "x-admin-token": "test-admin" },
        }),
      );
      expect(reloadRes.status).toBe(200);

      const stateRes = await reloadApp.fetch(
        new Request("http://local/admin/state", { headers: { "x-admin-token": "test-admin" } }),
      );
      const state = (await stateRes.json()) as any;
      expect(state.config.routeRpm).toBe(42);
      expect(state.config.maxConcurrentPerRoute).toBe(5);
      expect(state.config.dailyRequestCap).toBeUndefined();
    } finally {
      reloadApp.close();
      if (prevRpm === undefined) delete process.env.ROUTE_RPM;
      else process.env.ROUTE_RPM = prevRpm;
      if (prevConcurrent === undefined) delete process.env.MAX_CONCURRENT_PER_ROUTE;
      else process.env.MAX_CONCURRENT_PER_ROUTE = prevConcurrent;
      if (prevProxyFile === undefined) delete process.env.PROXY_FILE;
      else process.env.PROXY_FILE = prevProxyFile;
      if (prevMode === undefined) delete process.env.EGRESS_MODE;
      else process.env.EGRESS_MODE = prevMode;
      if (prevDirect === undefined) delete process.env.ALLOW_DIRECT;
      else process.env.ALLOW_DIRECT = prevDirect;
    }
  });

  test("POST /admin/reload hot-reloads .env changes and removed keys from disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-gw-env-"));
    const envPath = join(dir, ".env");
    const prevEnvFile = process.env.ENV_FILE;
    const prevProxyFile = process.env.PROXY_FILE;
    const prevRpm = process.env.ROUTE_RPM;
    const prevConcurrent = process.env.MAX_CONCURRENT_PER_ROUTE;
    const reloadApp = createApp(cfgFor(mock.url, mock.modelsUrl));
    try {
      process.env.PROXY_FILE = join(dir, "missing-proxies.txt");
      process.env.ENV_FILE = envPath;
      writeFileSync(envPath, "ROUTE_RPM=25\nMAX_CONCURRENT_PER_ROUTE=3\n", "utf8");

      const res1 = await reloadApp.fetch(
        new Request("http://local/admin/reload", {
          method: "POST",
          headers: { "x-admin-token": "test-admin" },
        }),
      );
      expect(res1.status).toBe(200);
      const state1 = (await (
        await reloadApp.fetch(new Request("http://local/admin/state", { headers: { "x-admin-token": "test-admin" } }))
      ).json()) as any;
      expect(state1.config.routeRpm).toBe(25);
      expect(state1.config.maxConcurrentPerRoute).toBe(3);

      // Update .env on disk without mutating process.env
      writeFileSync(envPath, "MAX_CONCURRENT_PER_ROUTE=7\n", "utf8");
      const res2 = await reloadApp.fetch(
        new Request("http://local/admin/reload", {
          method: "POST",
          headers: { "x-admin-token": "test-admin" },
        }),
      );
      expect(res2.status).toBe(200);
      const state2 = (await (
        await reloadApp.fetch(new Request("http://local/admin/state", { headers: { "x-admin-token": "test-admin" } }))
      ).json()) as any;
      expect(state2.config.routeRpm).toBe(10);
      expect(state2.config.maxConcurrentPerRoute).toBe(7);
    } finally {
      reloadApp.close();
      rmSync(dir, { recursive: true, force: true });
      if (prevEnvFile === undefined) delete process.env.ENV_FILE;
      else process.env.ENV_FILE = prevEnvFile;
      if (prevProxyFile === undefined) delete process.env.PROXY_FILE;
      else process.env.PROXY_FILE = prevProxyFile;
      if (prevRpm === undefined) delete process.env.ROUTE_RPM;
      else process.env.ROUTE_RPM = prevRpm;
      if (prevConcurrent === undefined) delete process.env.MAX_CONCURRENT_PER_ROUTE;
      else process.env.MAX_CONCURRENT_PER_ROUTE = prevConcurrent;
    }
  });
});

describe("security, CORS, body limit, and admin auth", () => {
  test("enforces API_KEYS, ALLOW_NO_AUTH=0, non-loopback fail-closed, ADMIN_TOKEN, and 413 body limit", async () => {
    const noAuthOff = createApp({ ...cfgFor(mock.url, mock.modelsUrl), allowNoAuth: false, apiKeys: [] });
    try {
      expect((await noAuthOff.fetch(new Request("http://local/v1/models"))).status).toBe(401);
    } finally {
      noAuthOff.close();
    }

    const nonLoopback = createApp({ ...cfgFor(mock.url, mock.modelsUrl), host: "0.0.0.0", allowNoAuth: true, apiKeys: [] });
    try {
      expect((await nonLoopback.fetch(new Request("http://local/v1/models"))).status).toBe(401);
    } finally {
      nonLoopback.close();
    }

    const secured = createApp({
      ...cfgFor(mock.url, mock.modelsUrl),
      apiKeys: ["sk-valid-1"],
      adminToken: "adm-secret-1",
      maxBodyBytes: 64,
    });
    await secured.ctx.registry.refresh();
    try {
      expect((await secured.fetch(new Request("http://local/v1/models"))).status).toBe(401);
      expect(
        (await secured.fetch(new Request("http://local/v1/models", { headers: { authorization: "Bearer wrong" } }))).status,
      ).toBe(401);
      expect(
        (await secured.fetch(new Request("http://local/v1/models", { headers: { "x-api-key": "sk-valid-1" } }))).status,
      ).toBe(200);

      // Admin token accepts x-admin-token and Bearer, rejects wrong token
      expect((await secured.fetch(new Request("http://local/admin/state"))).status).toBe(401);
      expect(
        (await secured.fetch(new Request("http://local/admin/state", { headers: { authorization: "Bearer adm-secret-1" } })))
          .status,
      ).toBe(200);

      // Oversized body returns 413 both via Content-Length and actual byte length
      const oversized = await secured.fetch(
        new Request("http://local/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer sk-valid-1" },
          body: JSON.stringify({ model: "deepseek-v4.1-flash-free", input: "x".repeat(128) }),
        }),
      );
      expect(oversized.status).toBe(413);
    } finally {
      secured.close();
    }
  });

  test("omits wildcard CORS on /admin/* and unauthenticated loopback /v1/*, and honors CORS_ORIGIN=''", async () => {
    // Default wildcard on unauthenticated loopback omits * on /admin/* and /v1/*
    const openLoopback = createApp({ ...cfgFor(mock.url, mock.modelsUrl), corsOrigin: "*", apiKeys: [], allowNoAuth: true });
    try {
      const v1Res = await openLoopback.fetch(
        new Request("http://local/v1/models", { headers: { origin: "https://evil.example" } }),
      );
      expect(v1Res.headers.get("access-control-allow-origin")).toBeNull();

      const optV1 = await openLoopback.fetch(
        new Request("http://local/v1/responses", { method: "OPTIONS", headers: { origin: "https://evil.example" } }),
      );
      expect(optV1.headers.get("access-control-allow-origin")).toBeNull();

      const adminRes = await openLoopback.fetch(
        new Request("http://local/admin/state", {
          headers: { "x-admin-token": "test-admin", origin: "https://evil.example" },
        }),
      );
      expect(adminRes.headers.get("access-control-allow-origin")).toBeNull();

      const healthRes = await openLoopback.fetch(
        new Request("http://local/health", { headers: { origin: "https://evil.example" } }),
      );
      expect(healthRes.headers.get("access-control-allow-origin")).toBe("*");
    } finally {
      openLoopback.close();
    }

    // Authenticated /v1/* allows configured wildcard, /admin/* still omits wildcard
    const authed = createApp({ ...cfgFor(mock.url, mock.modelsUrl), corsOrigin: "*", apiKeys: ["sk-1"] });
    try {
      const v1Res = await authed.fetch(
        new Request("http://local/v1/models", { headers: { "x-api-key": "sk-1", origin: "https://app.example" } }),
      );
      expect(v1Res.headers.get("access-control-allow-origin")).toBe("*");

      const adminRes = await authed.fetch(
        new Request("http://local/admin/state", {
          headers: { "x-admin-token": "test-admin", origin: "https://app.example" },
        }),
      );
      expect(adminRes.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      authed.close();
    }

    // CORS_ORIGIN="" disables CORS everywhere
    const disabledCors = loadConfig({ CORS_ORIGIN: "", PROXY_FILE: "" });
    expect(disabledCors.corsOrigin).toBe("");
    const noCorsApp = createApp({ ...cfgFor(mock.url, mock.modelsUrl), corsOrigin: disabledCors.corsOrigin, apiKeys: ["sk-1"] });
    try {
      const res = await noCorsApp.fetch(
        new Request("http://local/health", { headers: { origin: "https://app.example" } }),
      );
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      noCorsApp.close();
    }
  });
});

describe("responses lifecycle, routes, and error logging", () => {
  test("GET, DELETE, input_items, input_tokens, conversation, 501 batches, and cancel terminal guard", async () => {
    const isolated = createApp(cfgFor(mock.url, mock.modelsUrl));
    await isolated.ctx.registry.refresh();
    const send = (path: string, body: unknown, method = "POST") =>
      isolated.fetch(
        new Request(`http://local${path}`, {
          method,
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: method === "POST" ? JSON.stringify(body) : undefined,
        }),
      );
    try {
      // Create with conversation
      const r1 = await send("/v1/responses", {
        model: "deepseek-v4.1-flash-free",
        input: "turn one",
        conversation: "conv_1",
      });
      expect(r1.status).toBe(200);
      const b1 = (await r1.json()) as any;

      const got = await send(`/v1/responses/${b1.id}`, null, "GET");
      expect(got.status).toBe(200);
      expect(((await got.json()) as any).id).toBe(b1.id);

      const items = await send(`/v1/responses/${b1.id}/input_items`, null, "GET");
      expect(items.status).toBe(200);
      expect(((await items.json()) as any).data.length).toBeGreaterThan(0);

      // Cannot cancel already-completed response
      const badCancel = await send(`/v1/responses/${b1.id}/cancel`, null, "POST");
      expect(badCancel.status).toBe(400);

      // Conversation carries prior turn
      const r2 = await send("/v1/responses", {
        model: "deepseek-v4.1-flash-free",
        input: "turn two",
        conversation: "conv_1",
      });
      expect(r2.status).toBe(200);
      expect(JSON.stringify(mock.bodies.at(-1)?.messages)).toContain("turn one");

      const del = await send(`/v1/responses/${b1.id}`, null, "DELETE");
      expect(del.status).toBe(200);
      expect((await send(`/v1/responses/${b1.id}`, null, "GET")).status).toBe(404);

      const tok = await send("/v1/responses/input_tokens", { model: "deepseek-v4.1-flash-free", input: "hello world" });
      expect(tok.status).toBe(200);
      expect(((await tok.json()) as any).input_tokens).toBeGreaterThan(0);

      const batches = await send("/v1/messages/batches", {});
      expect(batches.status).toBe(501);

      // background + store=false logs 400 to request_log
      const badBg = await send("/v1/responses", {
        model: "deepseek-v4.1-flash-free",
        input: "x",
        background: true,
        store: false,
      });
      expect(badBg.status).toBe(400);
      expect(isolated.ctx.store.recentRequests(1)[0]?.status).toBe(400);
    } finally {
      isolated.close();
    }
  });

  test("mid-stream chunk.error logs 502 with error text and internal errors are masked", async () => {
    const errServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/models")) {
          return Response.json({ object: "list", data: [{ id: "deepseek-v4.1-flash-free" }] });
        }
        return new Response(
          `data: ${JSON.stringify({ error: { message: "upstream boom" } })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const isolated = createApp({
      ...cfgFor(`http://127.0.0.1:${errServer.port}/v1`, `http://127.0.0.1:${errServer.port}/v1/models`),
      quarantineMs: 0,
    });
    await isolated.ctx.registry.refresh();
    try {
      const respRes = await isolated.fetch(
        new Request("http://local/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: JSON.stringify({ model: "deepseek-v4.1-flash-free", input: "hi", stream: true }),
        }),
      );
      expect(respRes.status).toBe(200);
      const respEvents = parseSse(await respRes.text());
      expect(respEvents.some((e) => e.type === "response.failed")).toBe(true);

      const msgRes = await isolated.fetch(
        new Request("http://local/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: JSON.stringify({
            model: "deepseek-v4.1-flash-free",
            max_tokens: 32,
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      );
      expect(msgRes.status).toBe(200);
      const msgEvents = parseSse(await msgRes.text());
      expect(msgEvents.some((e) => e.type === "error")).toBe(true);

      const logs = isolated.ctx.store.recentRequests(5);
      const respLog = logs.find((l) => l.endpoint === "responses.stream");
      const msgLog = logs.find((l) => l.endpoint === "messages.stream");
      expect(respLog?.status).toBe(502);
      expect(respLog?.error).toBe("upstream boom");
      expect(msgLog?.status).toBe(502);
      expect(msgLog?.error).toBe("upstream boom");

      // Non-exposed internal error thrown during streaming is masked as "Internal server error"
      const maskApp = createApp(cfgFor(mock.url, mock.modelsUrl));
      await maskApp.ctx.registry.refresh();
      try {
        maskApp.ctx.store.putResponse = () => {
          throw new Error("secret sqlite path /var/db/secret.db");
        };
        const maskRes = await maskApp.fetch(
          new Request("http://local/v1/responses", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer test" },
            body: JSON.stringify({ model: "deepseek-v4.1-flash-free", input: "hi", stream: true }),
          }),
        );
        const maskText = await maskRes.text();
        expect(maskText).toContain("Internal server error");
        expect(maskText).not.toContain("/var/db/secret.db");
      } finally {
        maskApp.close();
      }
    } finally {
      isolated.close();
      errServer.stop(true);
    }
  });

  test("shutdown() drains active background tasks before closing SQLite", async () => {
    const slowServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname.endsWith("/models")) {
          return Response.json({ object: "list", data: [{ id: "deepseek-v4.1-flash-free" }] });
        }
        await Bun.sleep(200);
        return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    });
    const isolated = createApp(cfgFor(`http://127.0.0.1:${slowServer.port}/v1`, `http://127.0.0.1:${slowServer.port}/v1/models`));
    await isolated.ctx.registry.refresh();
    try {
      const res = await isolated.fetch(
        new Request("http://local/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: JSON.stringify({ model: "deepseek-v4.1-flash-free", input: "drain", background: true }),
        }),
      );
      expect(res.status).toBe(200);
      await isolated.shutdown(2000);
      expect(isolated.ctx.inflight.size).toBe(0);
    } finally {
      slowServer.stop(true);
    }
  });
});

describe("ModelRegistry and config edge cases", () => {
  test("ModelRegistry times out stalled JSON body, respects allowDirect=false and modelFallback=false", async () => {
    let hangBody = true;
    const stallServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        if (!hangBody) {
          return Response.json({ object: "list", data: [{ id: "mock-free" }] });
        }
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode('{"data":'));
          },
        });
        return new Response(stream, { headers: { "content-type": "application/json" } });
      },
    });
    try {
      const cfg = {
        ...cfgFor(mock.url, `http://127.0.0.1:${stallServer.port}/v1/models`),
        modelMap: { "my-alias": "missing-model" },
        modelFallback: false,
      };
      const reg = new ModelRegistry(cfg, new Logger("none"), undefined, 60);
      await reg.refresh();
      // Recovered after stalled body timeout (not wedged)
      hangBody = false;
      await reg.refresh();
      expect(reg.get("mock-free")).toBeTruthy();
      expect(() => reg.resolve("my-alias")).toThrow();

      // allowDirect=false with 0 proxies throws internally and does not hit upstreamModelsUrl
      let hit = false;
      const spyServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          hit = true;
          return Response.json({ data: [{ id: "spy-free" }] });
        },
      });
      try {
        const noDirectCfg = {
          ...cfg,
          egressMode: "auto" as const,
          allowDirect: false,
          proxies: [],
          upstreamModelsUrl: `http://127.0.0.1:${spyServer.port}/v1/models`,
        };
        const noDirectReg = new ModelRegistry(noDirectCfg, new Logger("none"), () => [], 200);
        await noDirectReg.refresh();
        expect(hit).toBe(false);
        expect(noDirectReg.get("spy-free")).toBeUndefined();
      } finally {
        spyServer.stop(true);
      }
    } finally {
      stallServer.stop(true);
    }
  });

  test("parseEnvFile escapes/comments, PROXY_FILE='', EGRESS_MODE validation, and reloadConfig shell-pinning", () => {
    const parsed = parseEnvFile(
      [
        'WIN_PATH="C:\\\\new\\\\test"',
        'QUOTED_COMMENT="hello # inside" # outside comment',
        "SINGLE_COMMENT='a # b' # c",
        'EMPTY=""',
        "UNQUOTED=abc # trailing",
      ].join("\n"),
    );
    expect(parsed.WIN_PATH).toBe("C:\\new\\test");
    expect(parsed.QUOTED_COMMENT).toBe("hello # inside");
    expect(parsed.SINGLE_COMMENT).toBe("a # b");
    expect(parsed.EMPTY).toBe("");
    expect(parsed.UNQUOTED).toBe("abc");

    // PROXY_FILE="" disables ./proxies.txt loading; invalid EGRESS_MODE throws
    const cfgEmptyProxy = loadConfig({ PROXY_FILE: "" });
    expect(cfgEmptyProxy.proxyFile).toBeUndefined();
    expect(() => loadConfig({ EGRESS_MODE: "proxy-only", PROXY_FILE: "" })).toThrow();

    // Explicit-path reloadConfig restores process.env fallback when key is removed from file
    const dir = mkdtempSync(join(tmpdir(), "oc-gw-pin-"));
    const envPath = join(dir, ".env");
    const prevRpm = process.env.ROUTE_RPM;
    try {
      process.env.ROUTE_RPM = "55";
      writeFileSync(envPath, "ROUTE_RPM=99\n", "utf8");
      expect(reloadConfig(envPath).routeRpm).toBe(99);
      writeFileSync(envPath, "", "utf8");
      expect(reloadConfig(envPath).routeRpm).toBe(55);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (prevRpm === undefined) delete process.env.ROUTE_RPM;
      else process.env.ROUTE_RPM = prevRpm;
    }

    // Startup shell-pinned key absent from initial .env is preserved across reloadConfig()
    const subDir = mkdtempSync(join(tmpdir(), "oc-gw-sub-"));
    const subEnv = join(subDir, ".env");
    try {
      writeFileSync(subEnv, "MAX_CONCURRENT_PER_ROUTE=2\n", "utf8");
      const proc = Bun.spawnSync(
        [
          "bun",
          "-e",
          `import { writeFileSync } from "node:fs";
           import { reloadConfig } from "./src/config.ts";
           writeFileSync(${JSON.stringify(subEnv)}, "ROUTE_RPM=10\\nMAX_CONCURRENT_PER_ROUTE=4\\n", "utf8");
           const cfg = reloadConfig();
           console.log(JSON.stringify({ rpm: cfg.routeRpm, conc: cfg.maxConcurrentPerRoute }));`,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, ENV_FILE: subEnv, ROUTE_RPM: "77", PROXY_FILE: "" },
        },
      );
      expect(proc.exitCode).toBe(0);
      const out = JSON.parse(new TextDecoder().decode(proc.stdout).trim());
      expect(out).toEqual({ rpm: 77, conc: 4 });
    } finally {
      rmSync(subDir, { recursive: true, force: true });
    }
  });
});



