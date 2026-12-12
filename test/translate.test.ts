import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { ModelRegistry } from "../src/models.ts";
import { Logger } from "../src/util/log.ts";
import { AnthropicStream, buildAnthropicMessage, prepareMessages } from "../src/translate/anthropic.ts";
import { applyTruncation, buildResponse, ResponsesStream, prepareResponses } from "../src/translate/responses.ts";
import { buildAnthropicChat } from "../src/translate/upstream.ts";
import { decodeBase64Text, estimateChatTokens, trimMessages } from "../src/translate/common.ts";
import { EMPTY_USAGE, type ChatMessage, type UpstreamEvent } from "../src/upstream/types.ts";
import { readSse } from "../src/util/sse.ts";

const cfg = { ...loadConfig(), injectCoreTools: false, injectEnvBlock: false };
const info = {
  id: "mock",
  name: "Mock",
  context: 100_000,
  output: 32_000,
  tools: true,
  vision: false,
  reasoning: true,
  raw: {},
};
const registry = {
  resolve: () => ({ requested: "mock", upstream: "mock", info }),
} as any;

function writer() {
  const sent: Array<{ data: any; event?: string }> = [];
  return {
    sent,
    send: (data: any, event?: string) => sent.push({ data, event }),
  } as any;
}

function anthropicPlan() {
  return prepareMessages(
    {
      model: "mock",
      max_tokens: 128,
      messages: [{ role: "user", content: "weather in two cities" }],
      tools: [
        { name: "get_weather", input_schema: { type: "object" } },
        { name: "get_time", input_schema: { type: "object" } },
      ],
    },
    { cfg, registry, apiKey: "k" },
  );
}

function responsesPlan() {
  return prepareResponses(
    {
      model: "mock",
      input: "hi",
      tools: [{ type: "function", name: "f", parameters: { type: "object" } }],
    },
    { cfg, registry, store: {} as any, apiKey: "k" },
  );
}

describe("Anthropic streaming", () => {
  test("keeps parallel tool calls separate and sequential", () => {
    const out = writer();
    const stream = new AnthropicStream(anthropicPlan(), out);
    stream.start();
    const events: UpstreamEvent[] = [
      { type: "tool_start", index: 0, id: "call_a", name: "get_weather" },
      { type: "tool_start", index: 1, id: "call_b", name: "get_time" },
      { type: "tool_args", index: 0, delta: '{"city":' },
      { type: "tool_args", index: 1, delta: '{"tz":' },
      { type: "tool_args", index: 0, delta: '"Taipei"}' },
      { type: "tool_args", index: 1, delta: '"Asia/Taipei"}' },
      { type: "tool_end", index: 0 },
      { type: "tool_end", index: 1 },
      { type: "finish", reason: "tool_calls" },
    ];
    for (const event of events) stream.onEvent(event);
    const message = stream.finish() as any;

    const tools = message.content.filter((block: any) => block.type === "tool_use");
    expect(tools.map((tool: any) => tool.name)).toEqual(["get_weather", "get_time"]);
    expect(tools.map((tool: any) => tool.input)).toEqual([
      { city: "Taipei" },
      { tz: "Asia/Taipei" },
    ]);

    const deltas = out.sent
      .map((entry: any) => entry.data)
      .filter((event: any) => event.type === "content_block_delta" && event.delta?.type === "input_json_delta");
    expect(deltas.map((event: any) => JSON.parse(event.delta.partial_json))).toEqual([
      { city: "Taipei" },
      { tz: "Asia/Taipei" },
    ]);
    expect(out.sent.every((entry: any) => entry.event === entry.data.type)).toBe(true);
  });
});

describe("Responses streaming", () => {
  test("preserves items and text emitted after a tool call", () => {
    const out = writer();
    const stream = new ResponsesStream(responsesPlan(), "resp_test", out);
    stream.start();
    const events: UpstreamEvent[] = [
      { type: "text", text: "hello" },
      { type: "tool_start", index: 0, id: "call_1", name: "f" },
      { type: "tool_args", index: 0, delta: '{"x":1}' },
      { type: "tool_end", index: 0 },
      { type: "text", text: " world" },
      { type: "finish", reason: "stop" },
    ];
    for (const event of events) stream.onEvent(event);
    const response = stream.finish() as any;

    expect(response.output.map((item: any) => item.type)).toEqual([
      "message",
      "function_call",
      "message",
    ]);
    expect(response.output_text).toBe("hello world");

    const doneIds = out.sent
      .map((entry: any) => entry.data)
      .filter((event: any) => event.type === "response.output_item.done")
      .map((event: any) => event.item.id);
    const outputIds = response.output.map((item: any) => item.id);
    expect(doneIds.sort()).toEqual(outputIds.sort());
    expect(out.sent.every((entry: any) => entry.event === entry.data.type)).toBe(true);
  });

  test("custom tool deltas agree with the final input", () => {
    const plan = prepareResponses(
      {
        model: "mock",
        input: "hi",
        tools: [{ type: "custom", name: "code", description: "run code" }],
      },
      { cfg, registry, store: {} as any, apiKey: "k" },
    );
    const out = writer();
    const stream = new ResponsesStream(plan, "resp_custom", out);
    stream.start();
    const events: UpstreamEvent[] = [
      { type: "tool_start", index: 0, id: "call_1", name: "code" },
      { type: "tool_args", index: 0, delta: '{"input":"print(1)"}' },
      { type: "tool_end", index: 0 },
      { type: "finish", reason: "tool_calls" },
    ];
    for (const event of events) stream.onEvent(event);
    const response = stream.finish() as any;

    const deltas = out.sent
      .map((entry: any) => entry.data)
      .filter((event: any) => event.type === "response.custom_tool_call_input.delta");
    expect(deltas.map((event: any) => event.delta).join("")).toBe("print(1)");
    expect(response.output[0].input).toBe("print(1)");
  });
});

describe("message trimming", () => {
  test("does not leave a tool result without its assistant call", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "old" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "f", arguments: '{"x":1}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "result" },
      { role: "user", content: "new" },
    ];
    const budget = estimateChatTokens([messages[2]!, messages[3]!]) + 1;
    const trimmed = trimMessages(messages, budget);

    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed[i]!.role !== "tool") continue;
      const previous = trimmed[i - 1];
      expect(previous?.role).toBe("assistant");
      expect(previous?.tool_calls?.some((call) => call.id === trimmed[i]!.tool_call_id)).toBe(true);
    }
  });
});

describe("base64 text", () => {
  test("decodes UTF-8 instead of Latin-1", () => {
    const encoded = Buffer.from("你好", "utf8").toString("base64");
    expect(decodeBase64Text(encoded)).toBe("你好");
  });
});

describe("translation & SSE regression fixes", () => {
  test("ResponsesStream.finish() retains error after fail()", () => {
    const out = writer();
    const stream = new ResponsesStream(responsesPlan(), "resp_fail", out);
    stream.start();
    stream.fail("rate limited");
    const response = stream.finish() as any;
    expect(response.status).toBe("failed");
    expect(response.error).toEqual({ code: "upstream_error", message: "rate limited" });
  });

  test("item_reference does not duplicate baseMessages, resolves prior inputItems, and guards cycles", () => {
    const mockStore = {
      getResponse: () => ({
        id: "resp_1",
        sessionKey: "s1",
        context: [{ role: "user", content: "turn1" }, { role: "assistant", content: "ack1" }],
        inputItems: [{ id: "in_1", type: "message", role: "user", content: [{ type: "input_text", text: "from-input" }] }],
        outputItems: [],
      }),
      getConversationItems: () => [
        { id: "conv_1", type: "message", role: "user", content: [{ type: "input_text", text: "history" }] },
      ],
    } as any;

    const convPlan = prepareResponses(
      {
        model: "mock",
        conversation: "c_1",
        input: [
          { type: "item_reference", id: "conv_1" },
          { type: "message", role: "user", content: "follow-up" },
        ],
      },
      { cfg, registry, store: mockStore, apiKey: "k" },
    );
    expect(convPlan.messages).toEqual([
      { role: "user", content: "history" },
      { role: "user", content: "history" },
      { role: "user", content: "follow-up" },
    ]);

    const prevPlan = prepareResponses(
      {
        model: "mock",
        previous_response_id: "resp_1",
        input: [{ type: "item_reference", id: "in_1" }],
      },
      { cfg, registry, store: mockStore, apiKey: "k" },
    );
    expect(prevPlan.messages).toEqual([
      { role: "user", content: "turn1" },
      { role: "assistant", content: "ack1" },
      { role: "user", content: "from-input" },
    ]);

    const circularStore = {
      getResponse: () => ({
        id: "resp_cyc",
        sessionKey: "s1",
        context: [],
        inputItems: [],
        outputItems: [{ id: "a", type: "item_reference" }],
      }),
      getConversationItems: () => [],
    } as any;
    expect(() =>
      prepareResponses(
        { model: "mock", previous_response_id: "resp_cyc", input: [{ type: "item_reference", id: "a" }] },
        { cfg, registry, store: circularStore, apiKey: "k" },
      ),
    ).toThrow("Circular item_reference");
  });

  test("Anthropic document block is preserved alongside text/image blocks", () => {
    const plan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Summarize:" },
              { type: "document", title: "notes", source: { type: "text", media_type: "text/plain", data: "hello doc" } },
            ],
          },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(plan.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Summarize:" },
          { type: "text", text: "[Document: notes]\nhello doc" },
        ],
      },
    ]);
  });

  test("Responses input_file parses parameterized data URLs and rejects parameterized PDFs", () => {
    const b64 = Buffer.from("你好", "utf8").toString("base64");
    const plan = prepareResponses(
      {
        model: "mock",
        input: [
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_file",
                filename: "hello.txt",
                file_data: `data:text/plain;charset=utf-8;base64,${b64}`,
              },
            ],
          },
        ],
      },
      { cfg, registry, store: {} as any, apiKey: "k" },
    );
    expect(plan.messages).toEqual([{ role: "user", content: "[File: hello.txt]\n你好" }]);

    expect(() =>
      prepareResponses(
        {
          model: "mock",
          input: [
            {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_file",
                  filename: "doc.pdf",
                  file_data: "data:application/pdf;name=doc.pdf;base64,JVBERi0=",
                },
              ],
            },
          ],
        },
        { cfg, registry, store: {} as any, apiKey: "k" },
      ),
    ).toThrow("not supported");
  });

  test("previous_response_id preserves current-turn developer/system input messages", () => {
    const mockStore = {
      getResponse: () => ({
        id: "resp_prev",
        sessionKey: "s1",
        context: [{ role: "system", content: "old" }, { role: "user", content: "hi" }],
        inputItems: [],
        outputItems: [],
      }),
      getConversationItems: () => [],
    } as any;
    const plan = prepareResponses(
      {
        model: "mock",
        previous_response_id: "resp_prev",
        input: [
          { role: "developer", content: "new rule" },
          { role: "user", content: "next" },
        ],
      },
      { cfg, registry, store: mockStore, apiKey: "k" },
    );
    expect(plan.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "system", content: "new rule" },
      { role: "user", content: "next" },
    ]);
  });

  test("fallback output_tokens counts non-injected tool call arguments", () => {
    const aPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "calc", input_schema: { type: "object" } }],
      },
      { cfg: { ...cfg, injectCoreTools: true }, registry, apiKey: "k" },
    );
    const aMsg = buildAnthropicMessage({
      plan: aPlan,
      text: "",
      reasoning: "",
      toolCalls: [
        { id: "c1", name: "calc", arguments: '{"expression":"1234567890123456"}' },
        { id: "c2", name: "read", arguments: '{"path":"/secret"}' },
      ],
      finishReason: "tool_calls",
      usage: { ...EMPTY_USAGE },
      id: "msg_1",
    }) as any;
    expect(aMsg.usage.output_tokens).toBeGreaterThan(0);

    const rPlan = responsesPlan();
    const rResp = buildResponse({
      plan: rPlan,
      id: "resp_1",
      createdAt: 1,
      text: "",
      reasoning: "",
      toolCalls: [{ id: "c1", name: "f", arguments: '{"payload":"abcdef1234567890"}' }],
      finishReason: "tool_calls",
      usage: { ...EMPTY_USAGE },
    }) as any;
    expect(rResp.usage.output_tokens).toBeGreaterThan(0);
    expect(rResp.usage.total_tokens).toBe(rResp.usage.input_tokens + rResp.usage.output_tokens);
  });

  test("context trimming accounts for tool schema token budget", () => {
    const bigTools = [
      {
        type: "function",
        name: "huge_tool",
        description: "x".repeat(4800),
        parameters: { type: "object", properties: { a: { type: "string", description: "y".repeat(2000) } } },
      },
    ];
    const smallRegistry = {
      resolve: () => ({ requested: "mock", upstream: "mock", info: { ...info, context: 3600, output: 512 } }),
    } as any;
    const oldUser = "old ".repeat(600); // ~600 tokens
    const oldReply = "reply ".repeat(1000); // ~1500 tokens
    const rPlan = prepareResponses(
      {
        model: "mock",
        max_output_tokens: 512,
        truncation: "auto",
        tools: bigTools,
        input: [
          { role: "user", content: oldUser },
          { role: "assistant", content: oldReply },
          { role: "user", content: "latest" },
        ],
      },
      { cfg, registry: smallRegistry, store: {} as any, apiKey: "k" },
    );
    const trimmedResp = applyTruncation(rPlan);
    expect(trimmedResp).toEqual([{ role: "user", content: "latest" }]);

    const aPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 512,
        tools: [{ name: "huge_tool", description: "x".repeat(4800), input_schema: { type: "object", properties: { a: { type: "string", description: "y".repeat(2000) } } } }],
        messages: [
          { role: "user", content: oldUser },
          { role: "assistant", content: oldReply },
          { role: "user", content: "latest" },
        ],
      },
      { cfg, registry: smallRegistry, apiKey: "k" },
    );
    const chatBody = buildAnthropicChat(aPlan, cfg) as any;
    expect(chatBody.messages).toEqual([{ role: "user", content: "latest" }]);
  });

  test("validates max_tool_calls and normalizes empty/object function_call arguments", () => {
    for (const bad of [-1, 1.5, "abc", "", true]) {
      expect(() =>
        prepareResponses({ model: "mock", input: "hi", max_tool_calls: bad }, { cfg, registry, store: {} as any, apiKey: "k" }),
      ).toThrow("max_tool_calls");
    }

    const plan = prepareResponses(
      {
        model: "mock",
        max_tool_calls: 0,
        input: [
          { type: "function_call", call_id: "c1", name: "f", arguments: "" },
          { type: "function_call", call_id: "c2", name: "f", arguments: { a: 1 } },
        ],
      },
      { cfg, registry, store: {} as any, apiKey: "k" },
    );
    expect(plan.maxToolCalls).toBe(0);
    expect(plan.messages[0]?.tool_calls?.map((c) => c.function.arguments)).toEqual(["{}", '{"a":1}']);

    const out = writer();
    const stream = new ResponsesStream(responsesPlan(), "resp_empty_args", out);
    stream.start();
    stream.onEvent({ type: "tool_start", index: 0, id: "call_empty", name: "f" });
    stream.onEvent({ type: "finish", reason: "tool_calls" });
    stream.finish();
    const argsDone = out.sent.find((e: any) => e.data.type === "response.function_call_arguments.done");
    expect(argsDone?.data.arguments).toBe("{}");
  });

  test("readSse splits trailing CRLF frames at EOF, preserves event:, and enforces timeouts", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode('event: ping\ndata: {"n":1}\r\r'));
        ctrl.close();
      },
    });
    const events: Array<{ event?: string; data: string }> = [];
    for await (const ev of readSse(body, { chunkTimeoutMs: 1000, totalTimeoutMs: 5000 })) {
      events.push(ev);
    }
    expect(events).toEqual([{ event: "ping", data: '{"n":1}' }]);

    const eofSplitBody = new ReadableStream<Uint8Array>({
      start(ctrl) {
        // Single chunk ending with \n\r? No, split across chunk or decoder flush:
        // when chunk 1 ends with \r and chunk 2 adds \ndata:..., the first \r becomes \n
        // and chunk 2 without trailing \n\n leaves the second event for EOF flush with event:.
        ctrl.enqueue(encoder.encode('event: first\ndata: {"n":1}\r\n\r'));
        ctrl.enqueue(encoder.encode('\nevent: second\ndata: {"n":2}'));
        ctrl.close();
      },
    });
    const eofEvents: Array<{ event?: string; data: string }> = [];
    for await (const ev of readSse(eofSplitBody, { chunkTimeoutMs: 1000, totalTimeoutMs: 5000 })) {
      eofEvents.push(ev);
    }
    expect(eofEvents).toEqual([
      { event: "first", data: '{"n":1}' },
      { event: "second", data: '{"n":2}' },
    ]);

    let aborted = false;
    const stalled = new ReadableStream<Uint8Array>({
      start() {},
    });
    await expect(
      (async () => {
        for await (const _ of readSse(stalled, {
          chunkTimeoutMs: 25,
          totalTimeoutMs: 500,
          abort: () => {
            aborted = true;
          },
        })) {
          // noop
        }
      })(),
    ).rejects.toThrow("upstream chunk timeout");
    expect(aborted).toBe(true);
  });

  test("Responses tool outputs extract input_image into contiguous trailing user message", () => {
    const plan = prepareResponses(
      {
        model: "mock",
        input: [
          { type: "message", role: "user", content: "Read both screenshots" },
          { type: "function_call", call_id: "c1", name: "read", arguments: "{\"path\":\"/tmp/a.png\"}" },
          { type: "function_call", call_id: "c2", name: "read", arguments: "{\"path\":\"/tmp/b.png\"}" },
          {
            type: "function_call_output",
            call_id: "c1",
            output: [
              { type: "input_text", text: "Read /tmp/a.png" },
              { type: "input_image", image_url: "data:image/png;base64,AAA", detail: "high" },
            ],
          },
          {
            type: "function_call_output",
            call_id: "c2",
            output: [{ type: "input_image", image_url: "data:image/jpeg;base64,BBB" }],
          },
        ],
      },
      { cfg, registry, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
    );

    expect(plan.messages).toEqual([
      { role: "user", content: "Read both screenshots" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read", arguments: "{\"path\":\"/tmp/a.png\"}" } },
          { id: "c2", type: "function", function: { name: "read", arguments: "{\"path\":\"/tmp/b.png\"}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "Read /tmp/a.png" },
      { role: "tool", tool_call_id: "c2", content: "[Image attached in following user message]" },
      {
        role: "user",
        content: [
          { type: "text", text: "Image(s) returned by tool call:" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAA", detail: "high" } },
          { type: "image_url", image_url: { url: "data:image/jpeg;base64,BBB" } },
        ],
      },
    ]);

    const mergedPlan = prepareResponses(
      {
        model: "mock",
        input: [
          { type: "function_call", call_id: "c3", name: "read", arguments: "{}" },
          {
            type: "function_call_output",
            call_id: "c3",
            output: [{ type: "input_image", image_url: "data:image/png;base64,CCC" }],
          },
          { type: "message", role: "user", content: "What color is it?" },
        ],
      },
      { cfg, registry, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
    );
    expect(mergedPlan.messages[2]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Image(s) returned by tool call:" },
        { type: "image_url", image_url: { url: "data:image/png;base64,CCC" } },
        { type: "text", text: "What color is it?" },
      ],
    });
  });

  test("Anthropic tool_result extracts image blocks into following user message", () => {
    const plan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [
          { role: "user", content: "Inspect /tmp/s1.png" },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_1", name: "read", input: { path: "/tmp/s1.png" } }],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: [
                  { type: "text", text: "Read image file [image/png]" },
                  { type: "image", source: { type: "base64", media_type: "image/png", data: "PNGDATA" } },
                ],
              },
              { type: "text", text: "Summarize what you see." },
            ],
          },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );

    expect(plan.messages).toEqual([
      { role: "user", content: "Inspect /tmp/s1.png" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "toolu_1", type: "function", function: { name: "read", arguments: "{\"path\":\"/tmp/s1.png\"}" } }],
      },
      { role: "tool", tool_call_id: "toolu_1", content: "Read image file [image/png]" },
      {
        role: "user",
        content: [
          { type: "text", text: "Image(s) returned by tool call:" },
          { type: "image_url", image_url: { url: "data:image/png;base64,PNGDATA" } },
          { type: "text", text: "Summarize what you see." },
        ],
      },
    ]);
  });

  test("ModelRegistry detects MIME image/* input modalities as vision=true", async () => {
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "deepseek-v4.1-flash-free", name: "DS", modalities: { input: ["text", "image/jpeg", "image/png"] } },
            { id: "iceman-free", name: "Ice", modalities: { input: ["text"] } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    try {
      const reg = new ModelRegistry({ ...loadConfig(), egressMode: "direct", freeModelsOnly: true } as any, new Logger("none"));
      await reg.refresh();
      expect(reg.get("deepseek-v4.1-flash-free")?.vision).toBe(true);
      expect(reg.get("iceman-free")?.vision).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
