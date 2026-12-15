import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/app.ts";
import type { App } from "../src/app.ts";
import { ConfigReloader, loadConfig, parseEnvFile, reloadConfig } from "../src/config.ts";
import type { Config } from "../src/config.ts";
import { ModelRegistry } from "../src/models.ts";
import { Logger } from "../src/util/log.ts";
import { raceWithAbort } from "../src/util/http.ts";
import { startMockUpstream } from "./mock-upstream.ts";

let mock: ReturnType<typeof startMockUpstream>;
let app: App;

function cfgFor(mockUrl: string, modelsUrl: string): Config {
  return {
    ...loadConfig({}),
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

  test("multi-OS headers align <env> and shell tool without cross-OS pollution", async () => {
    const linuxRes = await app.fetch(
      new Request("http://local/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test",
          "x-stainless-os": "Linux",
        },
        body: JSON.stringify({
          model: "deepseek-v4.1-flash-free",
          instructions: "Linux client instructions",
          input: "where am I?",
        }),
      }),
    );
    expect(linuxRes.status).toBe(200);
    const linuxSent = mock.bodies.at(-1)!;
    expect(linuxSent.messages[0].content).toContain("Linux client instructions");
    expect(linuxSent.messages[0].content).toContain("Working directory: .");
    expect(linuxSent.messages[0].content).toContain("Platform: linux");
    expect(linuxSent.messages[0].content).not.toMatch(/win32|C:\\workspace/i);
    const linuxShell = (linuxSent.tools as any[]).find((t) => t.function.name === "shell");
    expect(linuxShell.function.description).toContain("Commands run using bash.");
    expect(linuxShell.function.description).not.toMatch(/Windows|powershell/i);

    const macRes = await app.fetch(
      new Request("http://local/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": "test",
          "anthropic-version": "2023-06-01",
          "x-stainless-os": "MacOS",
          "x-gateway-workdir": "/Users/alice/repo",
        },
        body: JSON.stringify({
          model: "deepseek-v4.1-flash-free",
          max_tokens: 64,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );
    expect(macRes.status).toBe(200);
    const macSent = mock.bodies.at(-1)!;
    expect(macSent.messages[0].content).toContain("Working directory: /Users/alice/repo");
    expect(macSent.messages[0].content).toContain("Platform: darwin");

    const winRes = await app.fetch(
      new Request("http://local/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test",
          "x-stainless-os": "Windows",
          "x-gateway-workdir": "C:\\Users\\bob\\repo",
        },
        body: JSON.stringify({ model: "deepseek-v4.1-flash-free", input: "hi" }),
      }),
    );
    expect(winRes.status).toBe(200);
    const winSent = mock.bodies.at(-1)!;
    expect(winSent.messages[0].content).toContain("Working directory: C:\\Users\\bob\\repo");
    expect(winSent.messages[0].content).toContain("Platform: win32");
    const winShell = (winSent.tools as any[]).find((t) => t.function.name === "shell");
    expect(winShell.function.description).toContain("Windows using powershell");

    // Headerless request stays OS-neutral.
    const neutralRes = await post("/v1/responses", { model: "deepseek-v4.1-flash-free", input: "hi" });
    expect(neutralRes.status).toBe(200);
    const neutralSent = mock.bodies.at(-1)!;
    expect(neutralSent.messages[0].content).toBe("<env>\n  Working directory: .\n</env>");
    const neutralShell = (neutralSent.tools as any[]).find((t) => t.function.name === "shell");
    expect(neutralShell.function.description).not.toMatch(/Windows|powershell|bash/i);

    // Client-provided <env> passes through verbatim AND its Platform overrides conflicting SDK OS headers for shell tool.
    const selfEnv = "My prompt\n<env>\n  Working directory: /data/termux\n  Platform: linux\n</env>";
    const passthroughRes = await app.fetch(
      new Request("http://local/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test",
          "x-stainless-os": "Windows",
        },
        body: JSON.stringify({
          model: "deepseek-v4.1-flash-free",
          instructions: selfEnv,
          input: "hi",
        }),
      }),
    );
    expect(passthroughRes.status).toBe(200);
    const passthroughSent = mock.bodies.at(-1)!;
    expect(passthroughSent.messages[0].content).toBe(selfEnv);
    const passthroughShell = (passthroughSent.tools as any[]).find((t) => t.function.name === "shell");
    expect(passthroughShell.function.description).toContain("Commands run using bash.");
    expect(passthroughShell.function.description).not.toMatch(/Windows|powershell/i);

    // /admin/state exposes reloadable env/tool identity config fields.
    const adminState = (await (
      await app.fetch(new Request("http://local/admin/state", { headers: { "x-admin-token": "test-admin" } }))
    ).json()) as any;
    expect(adminState.config.opencodeWorkdir).toBe(".");
    expect(adminState.config.opencodePlatform).toBe("unknown");
    expect(adminState.config.injectEnvBlock).toBe(true);
    expect(adminState.config.injectCoreTools).toBe(true);
    expect(adminState.config.aliasClaudeTools).toBe(true);

    // Zero-injection mode (e.g. paid UPSTREAM_API_KEY) forwards verbatim with no <env> or tools.
    const paidApp = createApp({
      ...cfgFor(mock.url, mock.modelsUrl),
      upstreamApiKey: "sk-paid-key",
      injectEnvBlock: false,
      injectCoreTools: false,
    });
    try {
      await paidApp.ctx.registry.refresh();
      const paidRes = await paidApp.fetch(
        new Request("http://local/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: JSON.stringify({ model: "deepseek-v4.1-flash-free", instructions: "Clean only", input: "hi" }),
        }),
      );
      expect(paidRes.status).toBe(200);
      const paidSent = mock.bodies.at(-1)!;
      expect(paidSent.messages).toEqual([
        { role: "system", content: "Clean only" },
        { role: "user", content: "hi" },
      ]);
      expect(paidSent.tools).toBeUndefined();
    } finally {
      paidApp.close();
    }
  });

  test("injected core tools do not leak or replay", async () => {
    const res = await post("/v1/responses", { model: "deepseek-v4.1-flash-free", input: "phantom" });
    expect(res.status).toBe(200);
    const first = (await res.json()) as any;
    expect(first.output.some((i: any) => i.type === "function_call")).toBe(false);
    expect(mock.bodies.at(-1)!.tool_choice).toBe("none");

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

    // When client declares a compatible `bash` tool, an accidental injected `shell` call remaps to `bash` instead of stalling.
    const remappedRes = await post("/v1/responses", {
      model: "deepseek-v4.1-flash-free",
      input: "phantom",
      tools: [
        {
          type: "function",
          name: "bash",
          description: "Run bash command",
          parameters: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
      ],
    });
    expect(remappedRes.status).toBe(200);
    const remappedBody = (await remappedRes.json()) as any;
    const bashCall = remappedBody.output.find((i: any) => i.type === "function_call");
    expect(bashCall).toBeTruthy();
    expect(bashCall.name).toBe("bash");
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

  test("aliases Claude Code toolset on upstream wire and restores original names in stream, non-stream, and Responses history", async () => {
    const ccTools = [
      {
        name: "Bash",
        description: "Run bash",
        input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      },
      { name: "NotebookEdit", description: "Edit notebook", input_schema: { type: "object", properties: {} } },
      { name: "EnterWorktree", description: "Enter worktree", input_schema: { type: "object", properties: {} } },
    ];

    // 1. Anthropic non-stream tool call
    const res1 = await post("/v1/messages", {
      model: "deepseek-v4.1-flash-free",
      max_tokens: 128,
      messages: [{ role: "user", content: "please run_alias" }],
      tools: ccTools,
    });
    expect(res1.status).toBe(200);
    const sent1 = mock.bodies.at(-1)!;
    const sentNames1 = (sent1.tools as any[]).map((t) => t.function.name);
    expect(sentNames1).not.toContain("Bash");
    expect(sentNames1).not.toContain("NotebookEdit");
    expect(sentNames1).toContain("run_shell");
    expect(sentNames1).toContain("patch_cell");
    const body1 = (await res1.json()) as any;
    const call1 = body1.content.find((b: any) => b.type === "tool_use");
    expect(call1).toBeTruthy();
    expect(call1.name).toBe("Bash");
    expect(call1.input).toEqual({ command: "hostname" });

    // 2. Anthropic stream tool call
    const res2 = await post("/v1/messages", {
      model: "deepseek-v4.1-flash-free",
      max_tokens: 128,
      stream: true,
      messages: [{ role: "user", content: "please run_alias" }],
      tools: ccTools,
    });
    expect(res2.status).toBe(200);
    const events2 = parseSse(await res2.text());
    const start2 = events2.find((e) => e.type === "content_block_start" && e.content_block?.type === "tool_use");
    expect(start2?.content_block?.name).toBe("Bash");

    // 3. Responses multi-turn: Turn 1 persists original `Bash`, Turn 2 re-aliases `Bash` -> `run_shell` outbound
    const respTools = ccTools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.input_schema }));
    const r1 = await post("/v1/responses", {
      model: "deepseek-v4.1-flash-free",
      input: "please run_alias",
      tools: respTools,
    });
    expect(r1.status).toBe(200);
    const rb1 = (await r1.json()) as any;
    const fc1 = rb1.output.find((i: any) => i.type === "function_call");
    expect(fc1?.name).toBe("Bash");

    const r2 = await post("/v1/responses", {
      model: "deepseek-v4.1-flash-free",
      previous_response_id: rb1.id,
      input: [{ type: "function_call_output", call_id: fc1.call_id, output: "host-1" }],
      tools: respTools,
    });
    expect(r2.status).toBe(200);
    const sent2 = mock.bodies.at(-1)!;
    const prevAssistant = (sent2.messages as any[]).find((m) => m.role === "assistant" && m.tool_calls?.length);
    expect(prevAssistant?.tool_calls?.[0]?.function?.name).toBe("run_shell");

    // 4. Independent option: aliasClaudeTools=false disables aliasing while keeping injectCoreTools=true & /admin/state reflects it
    const disabledApp = createApp({
      ...cfgFor(mock.url, mock.modelsUrl),
      injectCoreTools: true,
      aliasClaudeTools: false,
    });
    await disabledApp.ctx.registry.refresh();
    try {
      const stateRes = await disabledApp.fetch(
        new Request("http://local/admin/state", { headers: { "x-admin-token": "test-admin" } }),
      );
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as any;
      expect(stateJson.config.injectCoreTools).toBe(true);
      expect(stateJson.config.aliasClaudeTools).toBe(false);

      const passRes = await disabledApp.fetch(
        new Request("http://local/v1/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "test",
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: "deepseek-v4.1-flash-free",
            max_tokens: 64,
            messages: [{ role: "user", content: "hello" }],
            tools: ccTools,
          }),
        }),
      );
      expect(passRes.status).toBe(200);
      const passSent = mock.bodies.at(-1)!;
      const passNames = (passSent.tools as any[]).map((t) => t.function.name);
      expect(passNames).toContain("Bash");
      expect(passNames).toContain("NotebookEdit");
      expect(passNames).toContain("shell");
      expect(passNames).not.toContain("run_shell");
    } finally {
      disabledApp.close();
    }
  });
});

describe("quota", () => {
  test("429 is surfaced and the egress is parked", async () => {
    const isolated = createApp(cfgFor(mock.url, mock.modelsUrl));
    await isolated.ctx.registry.refresh();
    try {
      const res = await isolated.fetch(
        new Request("http://local/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: JSON.stringify({ model: "quota-free", input: "hello" }),
        }),
      );
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBeTruthy();
      const body = (await res.json()) as any;
      expect(body.error.message).toContain("Free usage limit");
      const stats = isolated.ctx.pool.stats() as any;
      const direct = stats.routes.find((r: any) => r.id === "direct");
      expect(direct.blockedUntil).toBeTruthy();
    } finally {
      isolated.close();
    }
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
    const reloadApp = createApp(
      cfgFor(mock.url, mock.modelsUrl),
      new ConfigReloader({ envFilePath: join(tmpdir(), "nonexistent-reload.env") }),
    );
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
    writeFileSync(envPath, "ROUTE_RPM=25\nMAX_CONCURRENT_PER_ROUTE=3\n", "utf8");
    const reloader = new ConfigReloader({
      envFilePath: envPath,
      baseEnv: { PROXY_FILE: join(dir, "missing-proxies.txt") },
    });
    const reloadApp = createApp(cfgFor(mock.url, mock.modelsUrl), reloader);
    try {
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
      const allowHeaders = v1Res.headers.get("access-control-allow-headers") ?? "";
      expect(allowHeaders).toContain("x-gateway-platform");
      expect(allowHeaders).toContain("x-gateway-workdir");
      expect(allowHeaders).toContain("x-stainless-os");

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
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" } }] })}`,
            `data: ${JSON.stringify({ error: { message: "upstream boom" } })}`,
            "data: [DONE]",
            "",
          ].join("\n\n"),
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

  test("shutdown() aborts active SSE streams via shutdownCtrl and drains inflight before closing Store", async () => {
    const hangServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname.endsWith("/models")) {
          return Response.json({ object: "list", data: [{ id: "deepseek-v4.1-flash-free" }] });
        }
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`,
              ),
            );
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const isolated = createApp(cfgFor(`http://127.0.0.1:${hangServer.port}/v1`, `http://127.0.0.1:${hangServer.port}/v1/models`));
    await isolated.ctx.registry.refresh();
    try {
      const sseRes = await isolated.fetch(
        new Request("http://local/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: JSON.stringify({ model: "deepseek-v4.1-flash-free", input: "stream", stream: true }),
        }),
      );
      expect(sseRes.status).toBe(200);
      expect(isolated.ctx.inflight.size).toBeGreaterThan(0);
      await isolated.shutdown(2000);
      expect(isolated.ctx.shutdownCtrl.signal.aborted).toBe(true);
      expect(isolated.ctx.inflight.size).toBe(0);
      expect(isolated.ctx.store.isClosed).toBe(true);
      await sseRes.text();
    } finally {
      hangServer.stop(true);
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

    // Explicit-path ConfigReloader restores runtime baseEnv fallback when key is removed from file
    const dir = mkdtempSync(join(tmpdir(), "oc-gw-pin-"));
    const envPath = join(dir, ".env");
    try {
      const reloader = new ConfigReloader({
        envFilePath: join(dir, "startup.env"),
        baseEnv: {},
      });
      writeFileSync(envPath, "ROUTE_RPM=99\n", "utf8");
      expect(reloader.reload(envPath, { ROUTE_RPM: "55" }).routeRpm).toBe(99);
      writeFileSync(envPath, "", "utf8");
      expect(reloader.reload(envPath, { ROUTE_RPM: "55" }).routeRpm).toBe(55);

      // Backward-compatible reloadConfig() in a clean process restores process.env fallback
      const startupEnv = join(dir, "startup.env");
      writeFileSync(startupEnv, "ROUTE_RPM=55\n", "utf8");
      const compatProc = Bun.spawnSync(
        [
          "bun",
          "-e",
          `import { writeFileSync } from "node:fs";
           import { reloadConfig } from "./src/config.ts";
           writeFileSync(${JSON.stringify(envPath)}, "ROUTE_RPM=99\\n", "utf8");
           const first = reloadConfig(${JSON.stringify(envPath)}).routeRpm;
           writeFileSync(${JSON.stringify(envPath)}, "", "utf8");
           const second = reloadConfig(${JSON.stringify(envPath)}).routeRpm;
           console.log(JSON.stringify({ first, second }));`,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, ENV_FILE: startupEnv, ROUTE_RPM: "55", PROXY_FILE: "" },
        },
      );
      expect(compatProc.exitCode).toBe(0);
      expect(JSON.parse(new TextDecoder().decode(compatProc.stdout).trim())).toEqual({
        first: 99,
        second: 55,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Startup shell-pinned key absent from initial .env is preserved across reloadConfig()
    const subDir = mkdtempSync(join(tmpdir(), "oc-gw-sub-"));
    const subEnv = join(subDir, ".env");
    try {
      writeFileSync(subEnv, "MAX_CONCURRENT_PER_ROUTE=2\n", "utf8");
      const childEnv: Record<string, string | undefined> = { ...process.env };
      delete childEnv.MAX_CONCURRENT_PER_ROUTE;
      delete childEnv.ISOLATION_MODE;
      childEnv.ENV_FILE = subEnv;
      childEnv.ROUTE_RPM = "77";
      childEnv.PROXY_FILE = "";
      const configModule = join(process.cwd(), "src", "config.ts");
      const proc = Bun.spawnSync(
        [
          "bun",
          "-e",
          `import { writeFileSync } from "node:fs";
           import { ConfigReloader } from ${JSON.stringify(configModule)};
           const reloader = new ConfigReloader();
           writeFileSync(${JSON.stringify(subEnv)}, "ROUTE_RPM=10\\nMAX_CONCURRENT_PER_ROUTE=4\\n", "utf8");
           const cfg = reloader.reload();
           console.log(JSON.stringify({ rpm: cfg.routeRpm, conc: cfg.maxConcurrentPerRoute }));`,
        ],
        {
          cwd: subDir,
          env: childEnv,
        },
      );
      expect(proc.exitCode).toBe(0);
      const out = JSON.parse(new TextDecoder().decode(proc.stdout).trim());
      expect(out).toEqual({ rpm: 77, conc: 4 });
    } finally {
      rmSync(subDir, { recursive: true, force: true });
    }
  });

  test("readJson cancels oversized streaming bodies without Content-Length", async () => {
    const isolated = createApp({ ...cfgFor(mock.url, mock.modelsUrl), maxBodyBytes: 64 });
    await isolated.ctx.registry.refresh();
    try {
      let pulls = 0;
      let cancelled = false;
      const chunk = new TextEncoder().encode("x".repeat(40));
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          pulls++;
          ctrl.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      const res = await isolated.fetch(
        new Request("http://local/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: stream,
        }),
      );
      expect(res.status).toBe(413);
      expect(pulls).toBeLessThanOrEqual(3);
      expect(cancelled).toBe(true);
    } finally {
      isolated.close();
    }
  });

  test("ModelRegistry.resolve rejects unknown local IDs even when defaultModel is uncached, and stop() is monotonic", async () => {
    let hits = 0;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        hits++;
        return Response.json({
          data: [{ id: "catalog-free", capabilities: { input: [" text ", " image/png "] } }],
        });
      },
    });
    try {
      const cfg: Config = {
        ...cfgFor(mock.url, `http://127.0.0.1:${srv.port}/v1/models`),
        defaultModel: "custom-uncached-default",
        modelFallback: true,
        modelMap: { "aliased-model": "missing-target" },
      };
      const reg = new ModelRegistry(cfg, new Logger("none"));
      // Unknown non-foreign unmapped model must 404 even when defaultModel is not in catalog
      expect(() => reg.resolve("unknown-local-model")).toThrow(/not in the free catalog/);
      // Foreign or explicitly mapped models fall back to defaultModel
      expect(reg.resolve("claude-sonnet-4-5").upstream).toBe("custom-uncached-default");
      expect(reg.resolve("aliased-model").upstream).toBe("custom-uncached-default");

      await reg.refresh();
      expect(hits).toBe(1);
      expect(reg.get("catalog-free")?.vision).toBe(true);

      reg.stop();
      await reg.refresh();
      expect(hits).toBe(1);
    } finally {
      srv.stop(true);
    }
  });

  test("ConfigReloader honors ENV_FILE at startup, num() ignores whitespace, and /admin/reload returns 400 on invalid config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-gw-boot-"));
    const envPath = join(dir, "custom.env");
    writeFileSync(
      envPath,
      [
        "PORT=   ",
        "ROUTE_RPM=33",
        `PROXY_FILE=${join(dir, "missing.txt")}`,
        "EGRESS_MODE=direct",
      ].join("\n"),
      "utf8",
    );
    try {
      const reloader = new ConfigReloader({ envFilePath: envPath, baseEnv: {} });
      const booted = reloader.loadStartup();
      expect(booted.port).toBe(8787);
      expect(booted.routeRpm).toBe(33);
      expect(booted.egressMode).toBe("direct");

      const reloadApp = createApp({ ...cfgFor(mock.url, mock.modelsUrl), adminToken: "adm" }, reloader);
      try {
        writeFileSync(envPath, "EGRESS_MODE=bogus\n", "utf8");
        const badRes = await reloadApp.fetch(
          new Request("http://local/admin/reload", {
            method: "POST",
            headers: { "x-admin-token": "adm" },
          }),
        );
        expect(badRes.status).toBe(400);
        const badBody = (await badRes.json()) as any;
        expect(badBody.error.message).toContain("EGRESS_MODE");
      } finally {
        reloadApp.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("covers /ready, /metrics CORS restriction, /admin/probe, /admin/quotas, /v1/models/:id, and multimodal e2e", async () => {
    const isolated = createApp({
      ...cfgFor(mock.url, mock.modelsUrl),
      corsOrigin: "*",
      apiKeys: ["sk-e2e"],
    });
    await isolated.ctx.registry.refresh();
    try {
      const readyRes = await isolated.fetch(new Request("http://local/ready"));
      expect(readyRes.status).toBe(200);
      expect(((await readyRes.json()) as any).ready).toBe(true);

      const metricsRes = await isolated.fetch(
        new Request("http://local/metrics", { headers: { origin: "https://evil.example" } }),
      );
      expect(metricsRes.status).toBe(200);
      expect(metricsRes.headers.get("access-control-allow-origin")).toBeNull();
      expect(await metricsRes.text()).toContain("opencode_gateway_routes");

      const probeRes = await isolated.fetch(
        new Request("http://local/admin/probe", {
          method: "POST",
          headers: { "x-admin-token": "test-admin" },
        }),
      );
      expect(probeRes.status).toBe(200);

      const quotasRes = await isolated.fetch(
        new Request("http://local/admin/quotas", { headers: { "x-admin-token": "test-admin" } }),
      );
      expect(quotasRes.status).toBe(200);
      expect(((await quotasRes.json()) as any).pool).toBeTruthy();

      const singleOpenAI = await isolated.fetch(
        new Request("http://local/v1/models/mock-free", { headers: { "x-api-key": "sk-e2e" } }),
      );
      expect(singleOpenAI.status).toBe(200);
      const mOpenAI = (await singleOpenAI.json()) as any;
      expect(mOpenAI.type).toBe("chat");
      expect(mOpenAI.capabilities.input).toEqual(["text", "image"]);

      const singleAnth = await isolated.fetch(
        new Request("http://local/v1/models/mock-free", {
          headers: { "x-api-key": "sk-e2e", "anthropic-version": "2023-06-01" },
        }),
      );
      expect(singleAnth.status).toBe(200);
      const mAnth = (await singleAnth.json()) as any;
      expect(mAnth.type).toBe("model");
      expect(typeof mAnth.created_at).toBe("string");

      const imgRes = await isolated.fetch(
        new Request("http://local/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer sk-e2e" },
          body: JSON.stringify({
            model: "mock-free",
            input: [
              {
                role: "user",
                content: [
                  { type: "input_text", text: "describe" },
                  { type: "input_image", image_url: "data:image/png;base64,AAAA" },
                ],
              },
            ],
          }),
        }),
      );
      expect(imgRes.status).toBe(200);
      expect(JSON.stringify(mock.bodies.at(-1)?.messages)).toContain("data:image/png;base64,AAAA");
    } finally {
      isolated.close();
    }
  });

  test("raceWithAbort cleans timers and aborts on parentSignal", async () => {
    const parent = new AbortController();
    setTimeout(() => parent.abort(new Error("parent cancelled")), 15);
    await expect(
      raceWithAbort(
        (sig) =>
          new Promise((_, reject) => {
            sig.addEventListener("abort", () => reject(sig.reason), { once: true });
          }),
        5000,
        "timed out",
        parent.signal,
      ),
    ).rejects.toThrow(/parent cancelled/);
  });

  test("enforces multi-API_KEYS tenant isolation, max_tool_calls context truncation, accurate token endpoints, single reload probe, and OS-neutral Docker defaults", async () => {
    const isolated = createApp({
      ...cfgFor(mock.url, mock.modelsUrl),
      apiKeys: ["sk-tenant-a", "sk-tenant-b"],
      allowNoAuth: false,
      adminToken: "admin-secret",
      probeIntervalMs: 0,
    });
    await isolated.ctx.registry.refresh();
    const call = (path: string, key: string, body?: unknown, method = "POST") =>
      isolated.fetch(
        new Request(`http://local${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${key}`,
          },
          body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
        }),
      );
    try {
      // 1. Multi-API_KEYS tenant isolation on responses, previous_response_id, and conversations
      const rA = await call("/v1/responses", "sk-tenant-a", {
        model: "deepseek-v4.1-flash-free",
        input: "tenant-a-secret-turn",
        conversation: "shared-conv",
      });
      expect(rA.status).toBe(200);
      const bA = (await rA.json()) as any;

      expect((await call(`/v1/responses/${bA.id}`, "sk-tenant-b", undefined, "GET")).status).toBe(404);
      expect((await call(`/v1/responses/${bA.id}/input_items`, "sk-tenant-b", undefined, "GET")).status).toBe(404);
      expect((await call(`/v1/responses/${bA.id}/cancel`, "sk-tenant-b", undefined, "POST")).status).toBe(404);
      expect((await call(`/v1/responses/${bA.id}`, "sk-tenant-b", undefined, "DELETE")).status).toBe(404);
      expect(
        (
          await call("/v1/responses", "sk-tenant-b", {
            model: "deepseek-v4.1-flash-free",
            previous_response_id: bA.id,
            input: "steal",
          })
        ).status,
      ).toBe(404);

      // Tenant B using the same conversation ID must not see Tenant A's history
      const rB = await call("/v1/responses", "sk-tenant-b", {
        model: "deepseek-v4.1-flash-free",
        input: "tenant-b-turn",
        conversation: "shared-conv",
      });
      expect(rB.status).toBe(200);
      expect(JSON.stringify(mock.bodies.at(-1)?.messages)).not.toContain("tenant-a-secret-turn");

      // 2. max_tool_calls truncates persisted context so next previous_response_id turn has no orphan tool_calls
      const rMax = await call("/v1/responses", "sk-tenant-a", {
        model: "deepseek-v4.1-flash-free",
        input: "two_tools please",
        max_tool_calls: 1,
        tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: { k: { type: "number" } } } }],
      });
      expect(rMax.status).toBe(200);
      const bMax = (await rMax.json()) as any;
      expect((bMax.output as any[]).filter((i) => i.type === "function_call")).toHaveLength(1);
      const storedMax = isolated.ctx.store.getResponse(bMax.id)!;
      const lastAssistant = storedMax.context.findLast((m) => m.role === "assistant");
      expect(lastAssistant?.tool_calls?.map((c) => c.id)).toEqual(["call_keep"]);

      // 3. Token counting endpoints include tools and allow high thinking.budget_tokens on count_tokens
      const tokNoTools = (
        (await (
          await call("/v1/responses/input_tokens", "sk-tenant-a", {
            model: "deepseek-v4.1-flash-free",
            input: "hello",
          })
        ).json()) as any
      ).input_tokens;
      const tokWithTools = (
        (await (
          await call("/v1/responses/input_tokens", "sk-tenant-a", {
            model: "deepseek-v4.1-flash-free",
            input: "hello",
            tools: [
              {
                type: "function",
                name: "very_detailed_tool",
                description: "A long tool description to ensure tool definitions contribute to input token estimation",
                parameters: { type: "object", properties: { query: { type: "string" } } },
              },
            ],
          })
        ).json()) as any
      ).input_tokens;
      expect(tokWithTools).toBeGreaterThan(tokNoTools);

      const countHighBudget = await call("/v1/messages/count_tokens", "sk-tenant-a", {
        model: "deepseek-v4.1-flash-free",
        thinking: { type: "enabled", budget_tokens: 40_000 },
        messages: [{ role: "user", content: "你好世界" }],
      });
      expect(countHighBudget.status).toBe(200);
      expect(((await countHighBudget.json()) as any).input_tokens).toBeGreaterThan(0);

      // 4. Non-streaming request_log records fallback estimated tokens when upstream omits usage
      const rNoUsage = await call("/v1/responses", "sk-tenant-a", {
        model: "deepseek-v4.1-flash-free",
        input: "no_usage estimate me",
      });
      expect(rNoUsage.status).toBe(200);
      const latestLog = isolated.ctx.store.recentRequests(1)[0] as any;
      expect(latestLog.tokens_in).toBeGreaterThan(0);
      expect(latestLog.tokens_out).toBeGreaterThan(0);

      // 5. /admin/reload transitioning probeIntervalMs 0 -> >0 invokes probeAll once (not twice)
      let probeCalls = 0;
      const origProbeAll = (isolated.ctx.pool as any).prober.probeAll.bind((isolated.ctx.pool as any).prober);
      (isolated.ctx.pool as any).prober.probeAll = async () => {
        probeCalls++;
      };
      (isolated.ctx.reloader as any).reload = () => ({
        ...isolated.ctx.cfg,
        probeIntervalMs: 60_000,
      });
      const reloadRes = await isolated.fetch(
        new Request("http://local/admin/reload", {
          method: "POST",
          headers: { "x-admin-token": "admin-secret" },
        }),
      );
      expect(reloadRes.status).toBe(200);
      expect(probeCalls).toBe(1);
      (isolated.ctx.pool as any).prober.probeAll = origProbeAll;

      // 6. Dockerfile and docker-compose.yml preserve OS-neutral defaults (CWD-independent)
      const dockerfile = await Bun.file(new URL("../Dockerfile", import.meta.url)).text();
      const compose = await Bun.file(new URL("../docker-compose.yml", import.meta.url)).text();
      expect(dockerfile).toContain("OPENCODE_WORKDIR=.");
      expect(dockerfile).toContain("OPENCODE_PLATFORM=unknown");
      expect(compose).not.toContain("OPENCODE_WORKDIR: /workspace");
      expect(compose).not.toContain("OPENCODE_PLATFORM: linux");

      // 7. First-frame in-band SSE 429 maps to rate_limit_error with Retry-After header
      const origStream = isolated.ctx.runner.stream.bind(isolated.ctx.runner);
      (isolated.ctx.runner as any).stream = async function* () {
        yield { type: "error", message: "too fast", status: 429 };
      };
      const rlStreamRes = await call("/v1/responses", "sk-tenant-a", {
        model: "deepseek-v4.1-flash-free",
        input: "hello",
        stream: true,
      });
      expect(rlStreamRes.status).toBe(429);
      expect(rlStreamRes.headers.get("retry-after")).toBe("15");
      expect(((await rlStreamRes.json()) as any).error.type).toBe("rate_limit_error");
      (isolated.ctx.runner as any).stream = origStream;
    } finally {
      isolated.close();
    }

    // 8. Single-key deployment keeps legacy hdr: session key without tenant churn
    const singleKeyApp = createApp({
      ...cfgFor(mock.url, mock.modelsUrl),
      apiKeys: ["sk-single-only"],
      allowNoAuth: false,
    });
    await singleKeyApp.ctx.registry.refresh();
    try {
      const rSingle = await singleKeyApp.fetch(
        new Request("http://local/v1/responses", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sk-single-only",
            "x-gateway-session": "pi-session-1",
          },
          body: JSON.stringify({ model: "deepseek-v4.1-flash-free", input: "hello" }),
        }),
      );
      expect(rSingle.status).toBe(200);
      const bSingle = (await rSingle.json()) as any;
      const legacyKey = `hdr:${new Bun.CryptoHasher("sha256").update("hdr").update("pi-session-1").digest("hex").slice(0, 40)}`;
      expect(singleKeyApp.ctx.store.getResponse(bSingle.id)?.sessionKey).toBe(legacyKey);

      // 9. SQLITE_FULL during live requests must not fail /v1/responses or /v1/messages with 500
      const origQ = singleKeyApp.ctx.store.db.query.bind(singleKeyApp.ctx.store.db);
      (singleKeyApp.ctx.store.db as any).query = (sql: string) => {
        if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) {
          return {
            run: () => {
              throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
            },
            get: () => null,
            all: () => [],
          };
        }
        return origQ(sql);
      };
      try {
        const resResp = await singleKeyApp.fetch(
          new Request("http://local/v1/responses", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer sk-single-only" },
            body: JSON.stringify({ model: "deepseek-v4.1-flash-free", input: "disk full test", stream: false }),
          }),
        );
        expect(resResp.status).toBe(200);
        const resMsg = await singleKeyApp.fetch(
          new Request("http://local/v1/messages", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-api-key": "sk-single-only",
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({
              model: "deepseek-v4.1-flash-free",
              max_tokens: 64,
              messages: [{ role: "user", content: "disk full msg" }],
            }),
          }),
        );
        expect(resMsg.status).toBe(200);
        expect(singleKeyApp.ctx.store.storageWriteFailures).toBeGreaterThan(0);
      } finally {
        (singleKeyApp.ctx.store.db as any).query = origQ;
      }
    } finally {
      singleKeyApp.close();
    }
  });
});



