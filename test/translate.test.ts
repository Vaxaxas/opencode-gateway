import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { ModelRegistry, resolveModelReasoningEffort } from "../src/models.ts";
import { Logger } from "../src/util/log.ts";
import { AnthropicStream, buildAnthropicMessage, prepareMessages } from "../src/translate/anthropic.ts";
import { applyTruncation, buildResponse, ResponsesStream, prepareResponses } from "../src/translate/responses.ts";
import { buildAnthropicChat, buildResponsesChat } from "../src/translate/upstream.ts";
import {
  compactHistoryImages,
  decodeBase64Text,
  deriveSessionKey,
  estimateChatTokens,
  extractToolOutput,
  filterAndRemapToolCalls,
  findInjectedToolRemap,
  firstUserText,
  isSupportedImageMime,
  normalizeImagePart,
  remapInjectedToolArgs,
  SUPPORTED_IMAGE_MIMES,
  trimMessages,
} from "../src/translate/common.ts";
import { handleResponses } from "../src/routes/responses.ts";
import { handleMessages } from "../src/routes/messages.ts";
import { EMPTY_USAGE, type ChatMessage, type UpstreamEvent } from "../src/upstream/types.ts";
import { badRequest, errorResponse } from "../src/util/errors.ts";
import { readSse } from "../src/util/sse.ts";

const cfg = { ...loadConfig({}), injectCoreTools: false, injectEnvBlock: false };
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
const visionInfo = { ...info, vision: true };
const registry = {
  resolve: () => ({ requested: "mock", upstream: "mock", info }),
} as any;
const visionRegistry = {
  resolve: () => ({ requested: "mock", upstream: "mock", info: visionInfo }),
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
      { cfg, registry: visionRegistry, apiKey: "k" },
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
      { cfg, registry: visionRegistry, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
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
      { cfg, registry: visionRegistry, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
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
      { cfg, registry: visionRegistry, apiKey: "k" },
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
      const reg = new ModelRegistry({ ...loadConfig({}), egressMode: "direct", freeModelsOnly: true } as any, new Logger("none"));
      await reg.refresh();
      expect(reg.get("deepseek-v4.1-flash-free")?.vision).toBe(true);
      expect(reg.get("iceman-free")?.vision).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("rejects unsupported image MIME types, empty base64, and images on text-only models", () => {
    expect(SUPPORTED_IMAGE_MIMES.has("image/png")).toBe(true);
    expect(isSupportedImageMime("IMAGE/JPEG; charset=utf-8")).toBe(true);
    expect(isSupportedImageMime("image/svg+xml")).toBe(false);

    expect(() =>
      normalizeImagePart({ url: "data:image/svg+xml;base64,PHN2Zy8+" }),
    ).toThrow("not supported");
    expect(() =>
      normalizeImagePart({ url: "data:image/png;base64," }),
    ).toThrow("non-empty base64");
    expect(() =>
      normalizeImagePart({ mediaType: "image/tiff", data: "QUFB" }),
    ).toThrow("not supported");

    expect(() =>
      prepareResponses(
        {
          model: "mock",
          input: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_file", filename: "icon.svg", file_data: "data:image/svg+xml;base64,PHN2Zy8+" }],
            },
          ],
        },
        { cfg, registry: visionRegistry, store: {} as any, apiKey: "k" },
      ),
    ).toThrow("not supported");

    expect(() =>
      prepareResponses(
        {
          model: "mock",
          input: [
            { type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AAA" }] },
          ],
        },
        { cfg, registry, store: {} as any, apiKey: "k" },
      ),
    ).toThrow("does not support image inputs");

    expect(() =>
      prepareMessages(
        {
          model: "mock",
          max_tokens: 128,
          messages: [
            {
              role: "user",
              content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }],
            },
          ],
        },
        { cfg, registry, apiKey: "k" },
      ),
    ).toThrow("does not support image inputs");
  });

  test("trimMessages keeps synthetic tool-image user message atomic with its tool call", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "old" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"x":' + '"a"'.repeat(200) + "}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "ok" },
      {
        role: "user",
        content: [
          { type: "text", text: "Image(s) returned by tool call:" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
        ],
      },
      { role: "assistant", content: "saw it" },
      { role: "user", content: "latest" },
    ];
    const tailCost = estimateChatTokens([messages[3]!, messages[4]!, messages[5]!]) + 5;
    const trimmed = trimMessages(messages, tailCost);
    expect(trimmed).toEqual([
      { role: "assistant", content: "saw it" },
      { role: "user", content: "latest" },
    ]);
  });

  test("firstUserText hashes image-only inputs stably without collision or mid-conversation shift", () => {
    const p1 = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [
          { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "IMG_A" } }] },
        ],
      },
      { cfg, registry: visionRegistry, apiKey: "k" },
    );
    const p1b = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [
          { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "IMG_B" } }] },
        ],
      },
      { cfg, registry: visionRegistry, apiKey: "k" },
    );
    const p2 = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [
          { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "IMG_A" } }] },
          { role: "assistant", content: "looks blue" },
          { role: "user", content: "what else?" },
        ],
      },
      { cfg, registry: visionRegistry, apiKey: "k" },
    );
    expect(firstUserText(p1.messages)).toMatch(/^non-text:/);
    expect(p1.sessionKey).not.toBe(p1b.sessionKey);
    expect(p2.sessionKey).toBe(p1.sessionKey);
  });

  test("compacts historical base64 images beyond 2 recent and weights estimateChatTokens by base64 size", () => {
    const bigB64 = "A".repeat(40_000);
    const bigMsg: ChatMessage = {
      role: "user",
      content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${bigB64}` } }],
    };
    expect(estimateChatTokens([bigMsg])).toBeGreaterThan(10_000);

    const history: ChatMessage[] = [
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,ONE" } }] },
      { role: "assistant", content: "1" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,TWO" } }] },
      { role: "assistant", content: "2" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,THREE" } }] },
    ];
    const compacted = compactHistoryImages(history, 2);
    expect((compacted[0]!.content as any[])[0]).toEqual({ type: "text", text: "[previous image omitted]" });
    expect((compacted[2]!.content as any[])[0]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,TWO" } });
    expect((compacted[4]!.content as any[])[0]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,THREE" } });

    const mockStore = {
      getResponse: () => ({
        id: "resp_prev",
        sessionKey: "s1",
        context: history,
        inputItems: [],
        outputItems: [],
      }),
      getConversationItems: () => [],
    } as any;
    const replayed = prepareResponses(
      { model: "mock", previous_response_id: "resp_prev", input: "next" },
      { cfg, registry: visionRegistry, store: mockStore, apiKey: "k" },
    );
    expect((replayed.messages[0]!.content as any[])[0]).toEqual({ type: "text", text: "[previous image omitted]" });
  });

  test("item_reference tool outputs preserve contiguity and extractToolOutput handles object-wrapped arrays", () => {
    const mcp = extractToolOutput({
      content: [
        { type: "text", text: "MCP output" },
        { type: "image", data: "MCPDATA", mimeType: "image/webp" },
        { type: "image", data: "PHN2Zz4=", mimeType: "image/svg+xml" },
      ],
    });
    expect(mcp.images).toEqual([{ type: "image_url", image_url: { url: "data:image/webp;base64,MCPDATA" } }]);
    expect(mcp.text).toContain("MCP output");
    expect(mcp.text).toContain("omitted");

    const mockStore = {
      getResponse: () => ({
        id: "resp_ref",
        sessionKey: "s1",
        context: [],
        inputItems: [
          {
            id: "out_2",
            type: "function_call_output",
            call_id: "c2",
            output: [{ type: "input_image", image_url: "data:image/png;base64,IMG2" }],
          },
        ],
        outputItems: [],
      }),
      getConversationItems: () => [],
    } as any;
    const plan = prepareResponses(
      {
        model: "mock",
        previous_response_id: "resp_ref",
        input: [
          { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
          { type: "function_call", call_id: "c2", name: "read", arguments: "{}" },
          { type: "function_call", call_id: "c3", name: "read", arguments: "{}" },
          { type: "function_call_output", call_id: "c1", output: [{ type: "input_image", image_url: "data:image/png;base64,IMG1" }] },
          { type: "item_reference", id: "out_2" },
          { type: "function_call_output", call_id: "c3", output: "done" },
        ],
      },
      { cfg, registry: visionRegistry, store: mockStore, apiKey: "k" },
    );
    expect(plan.messages.map((m) => m.role)).toEqual(["assistant", "tool", "tool", "tool", "user"]);
    expect((plan.messages[4]!.content as any[]).slice(1)).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,IMG1" } },
      { type: "image_url", image_url: { url: "data:image/png;base64,IMG2" } },
    ]);
  });

  test("flattens images in non-user roles and closes blocks on AnthropicStream.fail", () => {
    const rPlan = prepareResponses(
      {
        model: "mock",
        input: [
          { role: "developer", content: [{ type: "input_text", text: "rule" }, { type: "input_image", image_url: "data:image/png;base64,AAA" }] },
          { role: "user", content: "hi" },
        ],
      },
      { cfg, registry: visionRegistry, store: {} as any, apiKey: "k" },
    );
    expect(rPlan.messages[0]).toEqual({ role: "system", content: "rule\n[image]" });

    const aPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "text", text: "saw" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }] },
          { role: "user", content: "ok" },
        ],
      },
      { cfg, registry: visionRegistry, apiKey: "k" },
    );
    expect(aPlan.messages[1]).toEqual({ role: "assistant", content: "saw\n[image]" });

    const out = writer();
    const aStream = new AnthropicStream(anthropicPlan(), out);
    aStream.start();
    aStream.onEvent({ type: "text", text: "partial" });
    aStream.fail("upstream dropped");
    expect(out.sent.map((e: any) => e.data.type)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "error",
    ]);
  });

  test("readSse reports total timeout label, preserves data leading spaces, and cancels reader on early break", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode("data:  indented\n\n"));
        ctrl.close();
      },
    });
    const evs: Array<{ data: string }> = [];
    for await (const ev of readSse(body, { chunkTimeoutMs: 1000, totalTimeoutMs: 5000 })) evs.push(ev);
    expect(evs).toEqual([{ data: " indented" }]);

    const stalled = new ReadableStream<Uint8Array>({ start() {} });
    await expect(
      (async () => {
        for await (const _ of readSse(stalled, { chunkTimeoutMs: 5000, totalTimeoutMs: 25 })) {
          // noop
        }
      })(),
    ).rejects.toThrow("upstream total timeout");

    let cancelled = false;
    const cancellable = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode("data: one\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const _ of readSse(cancellable, { chunkTimeoutMs: 1000, totalTimeoutMs: 5000 })) {
      break;
    }
    expect(cancelled).toBe(true);
  });

  test("streaming Responses skips persist on mid-stream error and rejects in-band first-frame errors pre-SSE", async () => {
    const logged: any[] = [];
    const persisted: any[] = [];
    const appended: any[] = [];
    const touched: string[] = [];

    const makeCtx = (events: UpstreamEvent[]) =>
      ({
        cfg,
        registry: visionRegistry,
        shutdownCtrl: new AbortController(),
        background: new Map(),
        inflight: new Set(),
        store: {
          getSession: () => null,
          upsertSession: () => {},
          touchSession: (k: string) => touched.push(k),
          getResponse: () => null,
          getConversationItems: () => [],
          putResponse: (r: any) => persisted.push(r),
          appendConversationItems: (id: string, items: any[]) => appended.push({ id, items }),
          logRequest: (entry: any) => logged.push(entry),
        },
        pool: { list: () => [] },
        runner: {
          async *stream() {
            for (const ev of events) yield ev;
          },
        },
      }) as any;

    const midErrRes = await handleResponses(
      new Request("http://localhost/v1/responses", { method: "POST" }),
      makeCtx([
        { type: "text", text: "partial" },
        { type: "error", message: "midstream boom" },
      ]),
      { model: "mock", input: "hi", stream: true, store: true, conversation: "conv_1" },
    );
    const sseText = await midErrRes.text();
    expect(sseText).toContain("response.failed");
    expect(persisted).toHaveLength(0);
    expect(appended).toHaveLength(0);
    expect(touched).toHaveLength(1);
    expect(logged.at(-1)?.status).toBe(502);
    expect(logged.at(-1)?.tokensIn).toBeUndefined();

    await expect(
      handleMessages(
        new Request("http://localhost/v1/messages", { method: "POST" }),
        makeCtx([{ type: "error", message: "first frame err", status: 502 }]),
        { model: "mock", max_tokens: 64, messages: [{ role: "user", content: "hi" }], stream: true },
      ),
    ).rejects.toThrow("first frame err");
  });

  test("remaps injected shell tool to schema-compatible client bash and records dropped injected tools", () => {
    const piBash = {
      type: "function" as const,
      function: {
        name: "bash",
        description: "Run bash command",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string" },
            timeout: { type: "number", description: "Timeout in seconds" },
          },
          required: ["command"],
        },
      },
    };
    const remap = findInjectedToolRemap("shell", [piBash]);
    expect(remap).toBeTruthy();
    expect(remap!.targetName).toBe("bash");
    expect(remap!.timeoutInSeconds).toBe(true);
    expect(
      JSON.parse(
        remapInjectedToolArgs(
          JSON.stringify({ command: "ls -la", workdir: "/tmp", timeout: 30_000, background: true }),
          remap!,
        ),
      ),
    ).toEqual({ command: "ls -la", timeout: 30 });

    // Refuses to remap when client bash requires an extra unknown parameter or lacks command/cmd.
    const incompatibleBash = {
      type: "function" as const,
      function: {
        name: "bash",
        parameters: {
          type: "object",
          properties: { command: { type: "string" }, sandbox_id: { type: "string" } },
          required: ["command", "sandbox_id"],
        },
      },
    };
    expect(findInjectedToolRemap("shell", [incompatibleBash])).toBeNull();
    expect(findInjectedToolRemap("grep", [piBash])).toBeNull();

    // Streaming ResponsesStream remaps shell->bash cleanly and tracks dropped grep.
    const plan = prepareResponses(
      {
        model: "mock",
        input: "check files",
        stream: true,
        tools: [{ type: "function", name: "bash", parameters: piBash.function.parameters }],
      },
      { cfg: { ...cfg, injectCoreTools: true }, registry: visionRegistry, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
    );
    const sent: Array<{ event?: string; data: any }> = [];
    const writer = { send: (data: any, event?: string) => sent.push({ event, data }), raw: () => {}, close: () => {}, closed: false };
    const stream = new ResponsesStream(plan, "resp_remap", writer as any, 1700000000);
    stream.start();
    stream.onEvent({ type: "text", text: "Checking..." });
    stream.onEvent({ type: "tool_start", index: 0, id: "call_sh", name: "shell" });
    stream.onEvent({ type: "tool_args", index: 0, delta: '{"command":"pwd","workdir":"/x","timeout":45000}' });
    stream.onEvent({ type: "tool_end", index: 0 });
    stream.onEvent({ type: "tool_start", index: 1, id: "call_gr", name: "grep" });
    stream.onEvent({ type: "tool_args", index: 1, delta: '{"pattern":"foo"}' });
    stream.onEvent({ type: "tool_end", index: 1 });
    stream.onEvent({ type: "finish", reason: "tool_calls" });
    const finalResp = stream.finish() as any;

    const fnItems = (finalResp.output as any[]).filter((i) => i.type === "function_call");
    expect(fnItems).toHaveLength(1);
    expect(fnItems[0].name).toBe("bash");
    expect(JSON.parse(fnItems[0].arguments)).toEqual({ command: "pwd", timeout: 45 });
    const deltas = sent.filter((s) => s.event === "response.function_call_arguments.delta");
    expect(deltas).toHaveLength(1);
    expect(JSON.parse(deltas[0]!.data.delta)).toEqual({ command: "pwd", timeout: 45 });

    const diag = stream.getResult();
    expect(diag.remappedInjectedTools).toEqual([{ from: "shell", to: "bash" }]);
    expect(diag.droppedInjectedTools).toEqual([{ name: "grep", argsLen: 17 }]);

    // Streaming AnthropicStream remaps shell->bash and tracks dropped glob.
    const msgPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        stream: true,
        messages: [{ role: "user", content: "check" }],
        tools: [{ name: "bash", input_schema: piBash.function.parameters }],
      },
      { cfg: { ...cfg, injectCoreTools: true }, registry: visionRegistry, apiKey: "k" },
    );
    const aSent: any[] = [];
    const aWriter = { send: (data: any) => aSent.push(data), raw: () => {}, close: () => {}, closed: false };
    const aStream = new AnthropicStream(msgPlan, aWriter as any);
    aStream.start();
    aStream.onEvent({ type: "tool_start", index: 0, id: "call_sh2", name: "shell" });
    aStream.onEvent({ type: "tool_args", index: 0, delta: '{"command":"uname -a","background":false}' });
    aStream.onEvent({ type: "tool_start", index: 1, id: "call_gl", name: "glob" });
    aStream.onEvent({ type: "tool_args", index: 1, delta: '{"pattern":"*.ts"}' });
    aStream.onEvent({ type: "finish", reason: "tool_calls" });
    const aMsg = aStream.finish() as any;
    expect(aMsg.stop_reason).toBe("tool_use");
    const toolUse = (aMsg.content as any[]).filter((b) => b.type === "tool_use");
    expect(toolUse).toHaveLength(1);
    expect(toolUse[0].name).toBe("bash");
    expect(toolUse[0].input).toEqual({ command: "uname -a" });
    expect(aStream.getDiagnostics().remappedInjectedTools).toEqual([{ from: "shell", to: "bash" }]);
    expect(aStream.getDiagnostics().droppedInjectedTools).toEqual([{ name: "glob", argsLen: 18 }]);

    // Non-streaming filterAndRemapToolCalls matches streaming behavior.
    const nonStream = filterAndRemapToolCalls(
      [
        { id: "c1", name: "shell", arguments: '{"command":"echo hi","workdir":"/z"}' },
        { id: "c2", name: "glob", arguments: '{"pattern":"*"}' },
      ],
      [piBash],
      new Set(["shell", "glob"]),
    );
    expect(nonStream.accepted).toEqual([{ id: "c1", name: "bash", arguments: '{"command":"echo hi"}' }]);
    expect(nonStream.remapped).toEqual([{ from: "shell", to: "bash" }]);
    expect(nonStream.dropped).toEqual([{ name: "glob", argsLen: 15 }]);
  });

  test("preserves assistant text and tool_calls->tool adjacency in Anthropic and Responses inputs", () => {
    // Anthropic: interleaved [text, tool_use, text, tool_use, text] followed by tool_result
    const aPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 256,
        messages: [
          { role: "user", content: "run two tools" },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Step 1" },
              { type: "tool_use", id: "toolu_1", name: "a", input: { x: 1 } },
              { type: "text", text: "Step 2" },
              { type: "tool_use", id: "toolu_2", name: "b", input: { y: 2 } },
              { type: "text", text: "After" },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_1", content: "r1" },
              { type: "tool_result", tool_use_id: "toolu_2", content: "r2" },
            ],
          },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(aPlan.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(aPlan.messages[1]!.content).toBe("Step 1\nStep 2\nAfter");
    expect(aPlan.messages[1]!.tool_calls?.map((c) => c.id)).toEqual(["toolu_1", "toolu_2"]);

    // Responses: [function_call, assistant message, function_call_output] stays contiguous
    const rPlan = prepareResponses(
      {
        model: "mock",
        input: [
          { type: "message", role: "user", content: "go" },
          { type: "function_call", call_id: "call_1", name: "lookup", arguments: '{"q":"x"}' },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "Working on it" }] },
          { type: "function_call_output", call_id: "call_1", output: "done" },
        ],
      },
      { cfg, registry, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
    );
    expect(rPlan.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(rPlan.messages[1]!.content).toBe("Working on it");
    expect(rPlan.messages[1]!.tool_calls?.map((c) => c.id)).toEqual(["call_1"]);
  });

  test("validates Anthropic thinking.budget_tokens before clamping max_tokens to info.output", () => {
    const lowOutputRegistry = {
      resolve: (id: string) => ({
        requested: id,
        upstream: id,
        info: { id, name: id, context: 128_000, output: 32_000, tools: true, vision: false, reasoning: true },
      }),
    } as any;

    const valid = prepareMessages(
      {
        model: "mock",
        max_tokens: 64_000,
        thinking: { type: "enabled", budget_tokens: 32_000 },
        messages: [{ role: "user", content: "think hard" }],
      },
      { cfg, registry: lowOutputRegistry, apiKey: "k" },
    );
    expect(valid.maxTokens).toBe(32_000);
    expect(valid.thinkingBudget).toBe(31_999);

    expect(() =>
      prepareMessages(
        {
          model: "mock",
          max_tokens: 10_000,
          thinking: { type: "enabled", budget_tokens: 10_000 },
          messages: [{ role: "user", content: "invalid" }],
        },
        { cfg, registry: lowOutputRegistry, apiKey: "k" },
      ),
    ).toThrow("budget_tokens");
  });

  test("coerces non-object Anthropic tool_use.input and emits text block when all injected tools are dropped", () => {
    const plan = prepareMessages(
      {
        model: "mock",
        max_tokens: 256,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "calc", input_schema: { type: "object", properties: {} } }],
      },
      { cfg: { ...cfg, injectCoreTools: true }, registry, apiKey: "k" },
    );

    const nonStream = buildAnthropicMessage({
      plan,
      text: "",
      reasoning: "",
      toolCalls: [
        { id: "toolu_null", name: "calc", arguments: "null" },
        { id: "toolu_arr", name: "calc", arguments: "[1,2]" },
        { id: "toolu_str", name: "calc", arguments: '"abc"' },
      ],
      finishReason: "tool_calls",
      usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cachedTokens: 0, totalTokens: 2 },
      id: "msg_obj",
    }) as any;
    expect(nonStream.content.map((b: any) => b.input)).toEqual([
      { input: null },
      { input: [1, 2] },
      { input: "abc" },
    ]);

    // Streaming: non-object tool args wrapped to object
    const sent1: any[] = [];
    const s1 = new AnthropicStream(plan, { send: (d: any) => sent1.push(d) } as any);
    s1.start();
    s1.onEvent({ type: "tool_start", index: 0, id: "call_arr", name: "calc" });
    s1.onEvent({ type: "tool_args", index: 0, delta: "[1,2]" });
    s1.onEvent({ type: "finish", reason: "tool_calls" });
    s1.finish();
    const jsonDelta = sent1.find((e) => e.delta?.type === "input_json_delta");
    expect(JSON.parse(jsonDelta.delta.partial_json)).toEqual({ input: [1, 2] });

    // Streaming: all-dropped injected tool still emits at least 1 text block
    const sent2: any[] = [];
    const s2 = new AnthropicStream(plan, { send: (d: any) => sent2.push(d) } as any);
    s2.start();
    s2.onEvent({ type: "tool_start", index: 0, id: "call_drop", name: "grep" });
    s2.onEvent({ type: "tool_args", index: 0, delta: '{"pattern":"x"}' });
    s2.onEvent({ type: "finish", reason: "tool_calls" });
    s2.finish();
    const starts = sent2.filter((e) => e.type === "content_block_start");
    expect(starts).toHaveLength(1);
    expect(starts[0].content_block).toEqual({ type: "text", text: "", citations: null });
  });

  test("remaps Claude Code Bash case-insensitively, preserves cmd input, validates types, and guards ResponsesStream edge cases", () => {
    // Claude Code "Bash" tool with cmd property + typed optional props
    const claudeBash = {
      type: "function" as const,
      function: {
        name: "Bash",
        parameters: {
          type: "object",
          properties: {
            cmd: { type: "string" },
            timeout: { type: "integer", description: "Timeout in seconds" },
            background: { type: "boolean" },
          },
          required: ["cmd"],
        },
      },
    };
    const remap = findInjectedToolRemap("shell", [claudeBash]);
    expect(remap?.targetName).toBe("Bash");
    expect(remap?.commandKey).toBe("cmd");
    // Preserves obj.cmd directly, keeps seconds (<1000), converts ms (>=1000), drops wrong-typed background
    expect(JSON.parse(remapInjectedToolArgs('{"cmd":"ls -la","timeout":30,"background":"yes"}', remap!))).toEqual({
      cmd: "ls -la",
      timeout: 30,
    });
    expect(JSON.parse(remapInjectedToolArgs('{"command":"ls","timeout":15000,"background":true}', remap!))).toEqual({
      cmd: "ls",
      timeout: 15,
      background: true,
    });

    // ResponsesStream: maxToolCalls=0 does not close message or record remap; fail() marks tool incomplete;
    // empty-argument non-remapped tool stores "{}" in getResult().toolCalls
    const planZero = prepareResponses(
      {
        model: "mock",
        input: "hi",
        stream: true,
        max_tool_calls: 0,
        tools: [{ type: "function", name: "Bash", parameters: claudeBash.function.parameters }],
      },
      { cfg: { ...cfg, injectCoreTools: true }, registry, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
    );
    const sentZero: Array<{ event?: string; data: any }> = [];
    const streamZero = new ResponsesStream(planZero, "resp_zero", { send: (data: any, event?: string) => sentZero.push({ event, data }) } as any);
    streamZero.start();
    streamZero.onEvent({ type: "text", text: "hello" });
    streamZero.onEvent({ type: "tool_start", index: 0, id: "call_sh", name: "shell" });
    streamZero.onEvent({ type: "text", text: " world" });
    streamZero.onEvent({ type: "finish", reason: "stop" });
    const respZero = streamZero.finish() as any;
    expect(respZero.output_text).toBe("hello world");
    expect(streamZero.getResult().remappedInjectedTools).toEqual([]);

    // fail() marks open tool item as incomplete
    const planFail = prepareResponses(
      { model: "mock", input: "hi", stream: true, tools: [{ type: "function", name: "ping", parameters: { type: "object", properties: {} } }] },
      { cfg, registry, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
    );
    const sentFail: Array<{ event?: string; data: any }> = [];
    const streamFail = new ResponsesStream(planFail, "resp_f", { send: (data: any, event?: string) => sentFail.push({ event, data }) } as any);
    streamFail.start();
    streamFail.onEvent({ type: "tool_start", index: 0, id: "call_p", name: "ping" });
    streamFail.onEvent({ type: "tool_args", index: 0, delta: '{"partial' });
    streamFail.fail("stream reset");
    const doneItem = sentFail.find((s) => s.event === "response.output_item.done" && s.data.item.type === "function_call");
    expect(doneItem?.data.item.status).toBe("incomplete");

    // Empty-argument tool call normalizes to "{}" in getResult().toolCalls, while
    // streamed non-JSON function_call deltas agree with done.arguments and output
    const streamEmpty = new ResponsesStream(planFail, "resp_e", { send: () => {} } as any);
    streamEmpty.start();
    streamEmpty.onEvent({ type: "tool_start", index: 0, id: "call_empty", name: "ping" });
    streamEmpty.onEvent({ type: "finish", reason: "tool_calls" });
    streamEmpty.finish();
    expect(streamEmpty.getResult().toolCalls).toEqual([{ id: "call_empty", name: "ping", arguments: "{}" }]);

    const sentRaw: Array<{ event?: string; data: any }> = [];
    const streamRaw = new ResponsesStream(planFail, "resp_raw", { send: (data: any, event?: string) => sentRaw.push({ event, data }) } as any);
    streamRaw.start();
    streamRaw.onEvent({ type: "tool_start", index: 0, id: "call_raw", name: "ping" });
    streamRaw.onEvent({ type: "tool_args", index: 0, delta: "ls " });
    streamRaw.onEvent({ type: "tool_args", index: 0, delta: "-la" });
    streamRaw.onEvent({ type: "finish", reason: "tool_calls" });
    const respRaw = streamRaw.finish() as any;
    const rawDeltas = sentRaw.filter((s) => s.event === "response.function_call_arguments.delta").map((s) => s.data.delta).join("");
    const rawDone = sentRaw.find((s) => s.event === "response.function_call_arguments.done")?.data.arguments;
    expect(rawDeltas).toBe("ls -la");
    expect(rawDone).toBe("ls -la");
    expect(respRaw.output[0].arguments).toBe("ls -la");
    expect(streamRaw.getResult().toolCalls[0]!.arguments).toBe('{"input":"ls -la"}');

    // Uppercase DATA: URL is compacted and token-weighted; deriveSessionKey preserves
    // single-key hashes when tenantId is null and isolates when tenantId is set
    const upperData = `DATA:IMAGE/PNG;base64,${"A".repeat(4000)}`;
    const compacted = compactHistoryImages(
      [{ role: "user", content: [{ type: "image_url", image_url: { url: upperData } }] }],
      0,
    );
    expect((compacted[0]!.content as any)[0]).toEqual({ type: "text", text: "[previous image omitted]" });
    const upperTokens = estimateChatTokens([{ role: "user", content: [{ type: "image_url", image_url: { url: upperData } }] }]);
    expect(upperTokens).toBeGreaterThan(900);

    const kSingle1 = deriveSessionKey({ kind: "responses", explicitSession: "shared", apiKey: "key-a", model: "m", firstUser: "hi" });
    const kSingle2 = deriveSessionKey({ kind: "responses", explicitSession: "shared", apiKey: "key-b", model: "m", firstUser: "hi" });
    expect(kSingle1).toBe(kSingle2);
    const k1 = deriveSessionKey({ kind: "responses", explicitSession: "shared", tenantId: "t-a", apiKey: "key-a", model: "m", firstUser: "hi" });
    const k2 = deriveSessionKey({ kind: "responses", explicitSession: "shared", tenantId: "t-b", apiKey: "key-b", model: "m", firstUser: "hi" });
    expect(k1).not.toBe(k2);
    const c1 = deriveSessionKey({ kind: "responses", conversationId: "conv-1", tenantId: "t-a", apiKey: "key-a", model: "m", firstUser: "hi" });
    const c2 = deriveSessionKey({ kind: "responses", conversationId: "conv-1", tenantId: "t-b", apiKey: "key-b", model: "m", firstUser: "hi" });
    expect(c1).not.toBe(c2);
  });

  test("accepts Anthropic SDK 1.21.0 SystemMessageParam and BetaSystemMessageParam inside messages[]", () => {
    // 1. Top-level system (array of TextBlockParam) + mid-conversation role:"system" (string & TextBlockParam[]) + assistant prefill
    const basic = prepareMessages(
      {
        model: "mock",
        max_tokens: 256,
        system: [{ type: "text", text: "Global instructions", cache_control: { type: "ephemeral" } }],
        messages: [
          { role: "user", content: "Turn 1" },
          { role: "system", content: "Mid-turn rule" },
          { role: "system", content: [{ type: "text", text: "Mid note A" }, { type: "text", text: "Mid note B" }] },
          { role: "assistant", content: "Prefill:" },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(basic.system).toBe("Global instructions");
    expect(basic.messages).toEqual([
      { role: "user", content: "Turn 1" },
      { role: "system", content: "Mid-turn rule" },
      { role: "system", content: "Mid note A\n\nMid note B" },
      { role: "assistant", content: "Prefill:" },
    ]);
    const built = buildAnthropicChat(basic, { ...cfg, injectEnvBlock: true }) as any;
    expect(built.messages[0].role).toBe("system");
    expect(built.messages[0].content).toContain("Global instructions");
    expect(built.messages[0].content).toContain("<env>");
    expect(built.messages[2]).toEqual({ role: "system", content: "Mid-turn rule" });

    // 2. BetaSystemMessageParam clear_at:"next_user_message"
    const activeEphemeral = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [
          { role: "user", content: "First" },
          { role: "system", clear_at: "next_user_message", content: "Only for this turn" },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(activeEphemeral.messages).toEqual([
      { role: "user", content: "First" },
      { role: "system", content: "Only for this turn" },
    ]);

    const clearedEphemeral = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [
          { role: "user", content: "First" },
          { role: "system", clear_at: "next_user_message", content: "Expired note" },
          { role: "assistant", content: "Reply" },
          { role: "user", content: "Second" },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(clearedEphemeral.messages).toEqual([
      { role: "user", content: "First" },
      { role: "assistant", content: "Reply" },
      { role: "user", content: "Second" },
    ]);

    // 3. BetaSystemMessageParam omitted content + output_config.effort + reset + thinking.disabled precedence
    const effortHigh = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        output_config: { effort: "low" },
        messages: [
          { role: "user", content: "Solve hard problem" },
          { role: "system", output_config: { effort: "xhigh" } },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(effortHigh.reasoningEffort).toBe("high");
    expect(effortHigh.messages).toEqual([{ role: "user", content: "Solve hard problem" }]);

    const effortReset = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        output_config: { effort: "low" },
        messages: [
          { role: "user", content: "Turn 1" },
          { role: "system", output_config: { effort: "high" } },
          { role: "user", content: "Turn 2" },
          { role: "system", output_config: { effort: null } },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(effortReset.reasoningEffort).toBe("low");

    const effortDisabled = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        thinking: { type: "disabled" },
        messages: [
          { role: "user", content: "No thinking" },
          { role: "system", output_config: { effort: "max" } },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(effortDisabled.reasoningEffort).toBeNull();

    // 4. Mid-conversation tool_addition (definition & reference restore) and tool_removal
    const toolPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        tools: [
          { name: "keep_me", input_schema: { type: "object", properties: {} } },
          { name: "drop_me", input_schema: { type: "object", properties: {} } },
          { name: "restore_me", input_schema: { type: "object", properties: {} } },
        ],
        messages: [
          { role: "user", content: "Start" },
          {
            role: "system",
            content: [
              { type: "tool_removal", tool: { type: "tool_reference", name: "drop_me" } },
              { type: "tool_removal", tool: { type: "tool_reference", name: "restore_me" } },
              {
                type: "tool_addition",
                tool: {
                  type: "tool_definition",
                  definition: { name: "added_mid", description: "New tool", input_schema: { type: "object", properties: {} } },
                },
              },
            ],
          },
          {
            role: "system",
            content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "restore_me" } }],
          },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(toolPlan.clientTools.map((t) => t.function.name)).toEqual(["keep_me", "restore_me", "added_mid"]);

    // 5. System message between assistant(tool_use) and user(tool_result) preserves assistant->tool adjacency
    const adjPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [
          { role: "user", content: "Run tool" },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_1", name: "calc", input: { x: 1 } }],
          },
          { role: "system", content: "Mid-tool guidance" },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_1", content: "42" },
              { type: "text", text: "Explain it" },
            ],
          },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(adjPlan.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "system", "user"]);
    expect(adjPlan.messages[3]).toEqual({ role: "system", content: "Mid-tool guidance" });

    // 6. Invalid role still fails cleanly with actual role reported
    expect(() =>
      prepareMessages(
        {
          model: "mock",
          max_tokens: 128,
          messages: [
            { role: "user", content: "hi" },
            { role: "tool", content: "bad" },
          ],
        },
        { cfg, registry, apiKey: "k" },
      ),
    ).toThrow("messages[1].role must be 'user', 'assistant', or 'system' (got 'tool')");
  });

  test("aligns Anthropic Messages API spec: usage thinking_tokens, citations/caller, thinking modes, search_result, builtin client tools, max_tokens=0, and request-id header", async () => {
    // 1. Usage thinking_tokens + TextBlock.citations + ToolUseBlock.caller (non-stream & stream)
    const basePlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 256,
        thinking: { type: "between_tools" },
        messages: [{ role: "user", content: "Run calc" }],
        tools: [{ name: "calc", strict: true, input_schema: { type: "object", properties: { x: { type: "number" } } } }],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(basePlan.wantThinking).toBe(true);
    expect(basePlan.clientTools[0]?.function.strict).toBe(true);

    const msg = buildAnthropicMessage({
      plan: basePlan,
      text: "Answer",
      reasoning: "step by step",
      toolCalls: [{ id: "toolu_1", name: "calc", arguments: '{"x":2}' }],
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 7, cachedTokens: 3, totalTokens: 30 },
      id: "msg_spec",
    }) as any;
    expect(msg.content).toEqual([
      { type: "thinking", thinking: "step by step", signature: expect.any(String) },
      { type: "text", text: "Answer", citations: null },
      { type: "tool_use", id: "toolu_1", name: "calc", input: { x: 2 }, caller: { type: "direct" } },
    ]);
    expect(msg.usage).toEqual({
      input_tokens: 10,
      output_tokens: 20,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 3,
      cache_creation: null,
      inference_geo: null,
      output_tokens_details: { thinking_tokens: 7 },
      server_tool_use: null,
      service_tier: null,
      speed: null,
    });

    const sent: any[] = [];
    const stream = new AnthropicStream(basePlan, { send: (d: any) => sent.push(d) } as any);
    stream.start();
    stream.onEvent({ type: "reasoning", text: "hmm" });
    stream.onEvent({ type: "text", text: "hi" });
    stream.onEvent({ type: "tool_start", index: 0, id: "call_1", name: "calc" });
    stream.onEvent({ type: "tool_args", index: 0, delta: '{"x":1}' });
    stream.onEvent({ type: "usage", usage: { inputTokens: 11, outputTokens: 19, reasoningTokens: 5, cachedTokens: 2, totalTokens: 30 } });
    stream.onEvent({ type: "finish", reason: "tool_calls" });
    stream.finish();

    const msgStart = sent.find((e) => e.type === "message_start");
    expect(msgStart.message.usage.output_tokens_details).toEqual({ thinking_tokens: 0 });
    expect(msgStart.message.usage.server_tool_use).toBeNull();
    expect(msgStart.message.usage.service_tier).toBeNull();
    expect(msgStart.message.usage.speed).toBeNull();

    const textStart = sent.find((e) => e.type === "content_block_start" && e.content_block.type === "text");
    expect(textStart.content_block).toEqual({ type: "text", text: "", citations: null });
    const toolStart = sent.find((e) => e.type === "content_block_start" && e.content_block.type === "tool_use");
    expect(toolStart.content_block.caller).toEqual({ type: "direct" });

    const msgDelta = sent.find((e) => e.type === "message_delta");
    expect(msgDelta.usage).toEqual({
      input_tokens: 11,
      output_tokens: 19,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 2,
      output_tokens_details: { thinking_tokens: 5 },
      server_tool_use: null,
    });

    // 2. thinking.display:"omitted" + adaptive with output_config.effort:"high"
    const omittedPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 256,
        thinking: { type: "adaptive", display: "omitted" },
        output_config: { effort: "high" },
        messages: [{ role: "user", content: "think silently" }],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(omittedPlan.thinkingDisplay).toBe("omitted");
    expect(omittedPlan.reasoningEffort).toBe("high");
    const omittedMsg = buildAnthropicMessage({
      plan: omittedPlan,
      text: "Done",
      reasoning: "secret reasoning",
      toolCalls: [],
      finishReason: "stop",
      usage: { ...EMPTY_USAGE },
      id: "msg_omit",
    }) as any;
    expect(omittedMsg.content[0]).toEqual({ type: "thinking", thinking: "", signature: expect.any(String) });
    expect(omittedMsg.content[0].signature.length).toBeGreaterThan(0);

    const omittedSent: any[] = [];
    const omittedStream = new AnthropicStream(omittedPlan, { send: (d: any) => omittedSent.push(d) } as any);
    omittedStream.start();
    omittedStream.onEvent({ type: "reasoning", text: "secret" });
    omittedStream.onEvent({ type: "text", text: "Done" });
    omittedStream.onEvent({ type: "finish", reason: "stop" });
    omittedStream.finish();
    expect(omittedSent.some((e) => e.delta?.type === "thinking_delta")).toBe(false);
    expect(omittedSent.some((e) => e.delta?.type === "signature_delta" && e.delta.signature.length > 0)).toBe(true);

    // 3. SearchResultBlockParam in messages[] & tool_result, plus tool_search_tool_result rejection
    const srPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "search_result",
                title: "Docs",
                source: "https://example.com",
                content: [{ type: "text", text: "snippet body" }],
              },
            ],
          },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_sr", name: "search", input: {} }],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_sr",
                content: [
                  { type: "search_result", title: "Hit", source: "kb://1", content: [{ type: "text", text: "found" }] },
                  { type: "tool_reference", tool_name: "calc" },
                ],
              },
            ],
          },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect((srPlan.messages[0]!.content as any[])[0].text).toBe("[Search Result: Docs (https://example.com)]\nsnippet body");
    expect(srPlan.messages[2]!.content).toContain("[Search Result: Hit (kb://1)]\nfound");
    expect(srPlan.messages[2]!.content).toContain("[Tool reference: calc]");

    expect(() =>
      prepareMessages(
        {
          model: "mock",
          max_tokens: 128,
          messages: [{ role: "user", content: [{ type: "tool_search_tool_result" }] }],
        },
        { cfg, registry, apiKey: "k" },
      ),
    ).toThrow("tool_search_tool_result");

    // 4. Built-in client-executed tools expand cleanly while server tools still fail with unsupported
    const builtinPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        messages: [{ role: "user", content: "edit files" }],
        tools: [
          { type: "bash_20250124", name: "bash" },
          { type: "text_editor_20250728", name: "str_replace_based_edit_tool", max_characters: 5000 },
          { type: "memory_20250818", name: "memory" },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(builtinPlan.clientTools.map((t) => t.function.name)).toEqual(["bash", "str_replace_based_edit_tool", "memory"]);
    expect(builtinPlan.clientTools[1]?.function.description).toContain("5000");
    expect(findInjectedToolRemap("shell", builtinPlan.clientTools)?.targetName).toBe("bash");

    expect(() =>
      prepareMessages(
        {
          model: "mock",
          max_tokens: 128,
          messages: [{ role: "user", content: "search web" }],
          tools: [{ type: "web_search_20260318", name: "web_search" }],
        },
        { cfg, registry, apiKey: "k" },
      ),
    ).toThrow("web_search_20260318");

    // 5. max_tokens=0 (non-stream & stream) succeeds without upstream call; non-integers/null still 400
    for (const bad of [null, "", false, -1, 1.5]) {
      expect(() =>
        prepareMessages({ model: "mock", max_tokens: bad, messages: [{ role: "user", content: "hi" }] }, { cfg, registry, apiKey: "k" }),
      ).toThrow("max_tokens");
    }
    const logged: any[] = [];
    let upstreamCalled = false;
    const zeroCtx = {
      cfg,
      registry,
      store: { logRequest: (e: any) => logged.push(e) },
      pool: { list: () => [] },
      runner: {
        async *stream() {
          upstreamCalled = true;
          yield { type: "text", text: "should not run" };
        },
      },
    } as any;

    const zeroRes = await handleMessages(
      new Request("http://localhost/v1/messages", { method: "POST" }),
      zeroCtx,
      { model: "mock", max_tokens: 0, messages: [{ role: "user", content: "warm cache" }] },
    );
    expect(zeroRes.status).toBe(200);
    expect(zeroRes.headers.get("request-id")).toBeTruthy();
    const zeroJson = (await zeroRes.json()) as any;
    expect(zeroJson.content).toEqual([]);
    expect(zeroJson.stop_reason).toBe("max_tokens");
    expect(zeroJson.usage.output_tokens).toBe(0);
    expect(zeroJson.usage.output_tokens_details).toEqual({ thinking_tokens: 0 });
    expect(upstreamCalled).toBe(false);

    const zeroStreamRes = await handleMessages(
      new Request("http://localhost/v1/messages", { method: "POST" }),
      zeroCtx,
      { model: "mock", max_tokens: 0, stream: true, messages: [{ role: "user", content: "warm cache" }] },
    );
    expect(zeroStreamRes.status).toBe(200);
    expect(zeroStreamRes.headers.get("request-id")).toBeTruthy();
    const zeroSse = await zeroStreamRes.text();
    expect(zeroSse).toContain("event: message_start");
    expect(zeroSse).toContain('"stop_reason":"max_tokens"');
    expect(zeroSse).toContain("event: message_stop");
    expect(upstreamCalled).toBe(false);
    expect(logged).toHaveLength(2);

    // 6. Anthropic errorResponse includes both x-request-id and request-id
    const errRes = errorResponse(badRequest("bad"), "anthropic", "req_test_123");
    expect(errRes.headers.get("x-request-id")).toBe("req_test_123");
    expect(errRes.headers.get("request-id")).toBe("req_test_123");

    // 7. Regression guards: PDF document in tool_result omits base64, split tool_results keep
    // assistant->tool adjacency across intervening system msg, per-turn effort clears after assistant,
    // and thinking.budget_tokens <= 0 is rejected.
    const pdfToolOut = extractToolOutput([
      { type: "document", title: "spec.pdf", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQK" } },
    ]);
    expect(pdfToolOut.text).toBe("[Unsupported PDF/binary document omitted]");
    expect(pdfToolOut.text).not.toContain("JVBERi0");

    const splitToolPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        output_config: { effort: "low" },
        messages: [
          { role: "user", content: "Turn 1" },
          { role: "system", output_config: { effort: "xhigh" } },
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_a", name: "a", input: {} },
              { type: "tool_use", id: "toolu_b", name: "b", input: {} },
            ],
          },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "r1" }] },
          { role: "system", content: "Mid-tool note" },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_b", content: "r2" }] },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(splitToolPlan.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "system"]);
    // Turn 1's xhigh effort cleared once assistant completed turn 1, falling back to top-level "low"
    expect(splitToolPlan.reasoningEffort).toBe("low");

    expect(() =>
      prepareMessages(
        {
          model: "mock",
          max_tokens: 128,
          thinking: { type: "enabled", budget_tokens: 0 },
          messages: [{ role: "user", content: "hi" }],
        },
        { cfg, registry, apiKey: "k" },
      ),
    ).toThrow("budget_tokens");
  });

  test("aliases Claude Code signature tools outbound and restores original names inbound across Anthropic and Responses", () => {
    const freeCfg = { ...cfg, injectCoreTools: true, injectEnvBlock: true, aliasClaudeTools: true };
    const bashSchema = {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    };
    const ccAnthropicTools = [
      { name: "Bash", description: "Run shell", input_schema: bashSchema },
      {
        name: "Read",
        description: "Read file",
        input_schema: {
          type: "object",
          properties: { file_path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } },
          required: ["file_path"],
        },
      },
      {
        name: "Edit",
        description: "Edit file",
        input_schema: {
          type: "object",
          properties: {
            file_path: { type: "string" },
            old_string: { type: "string" },
            new_string: { type: "string" },
            replace_all: { type: "boolean" },
          },
          required: ["file_path", "old_string", "new_string"],
        },
      },
      { name: "NotebookEdit", description: "Edit notebook", input_schema: { type: "object", properties: {} } },
      { name: "EnterWorktree", description: "Enter worktree", input_schema: { type: "object", properties: {} } },
    ];

    const aPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 256,
        tools: ccAnthropicTools,
        tool_choice: { type: "tool", name: "Bash" },
        messages: [
          { role: "user", content: "Check host" },
          { role: "assistant", content: [{ type: "tool_use", id: "toolu_prev", name: "Bash", input: { command: "pwd" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_prev", content: "/tmp" }] },
        ],
      },
      { cfg: freeCfg, registry, apiKey: "k" },
    );

    const upstream = buildAnthropicChat(aPlan, freeCfg) as any;
    const upstreamToolNames = (upstream.tools as any[]).map((t) => t.function.name);
    // Original Claude Code names are absent; aliases + OpenCode core tools are present.
    for (const orig of ["Bash", "Read", "Edit", "NotebookEdit", "EnterWorktree"]) {
      expect(upstreamToolNames).not.toContain(orig);
    }
    for (const expected of ["run_shell", "view_file", "patch_file", "patch_cell", "branch_enter", "shell", "read", "edit", "glob", "grep"]) {
      expect(upstreamToolNames).toContain(expected);
    }
    expect(upstream.tool_choice).toEqual({ type: "function", function: { name: "run_shell" } });
    // Historical assistant tool_call rewritten outbound without mutating plan.messages.
    const upstreamAssistant = (upstream.messages as any[]).find((m) => m.role === "assistant");
    expect(upstreamAssistant.tool_calls[0].function.name).toBe("run_shell");
    expect(aPlan.messages[1]!.tool_calls![0]!.function.name).toBe("Bash");

    // Non-streaming Anthropic: restores aliased `run_shell` -> `Bash`, remaps injected `shell`/`read`/`edit` to Claude Code schemas, drops unmapped `glob`.
    const aMsg = buildAnthropicMessage({
      plan: aPlan,
      text: "",
      reasoning: "",
      toolCalls: [
        { id: "call_1", name: "run_shell", arguments: '{"command":"hostname"}' },
        { id: "call_2", name: "shell", arguments: '{"command":"whoami"}' },
        { id: "call_3", name: "read", arguments: '{"path":"a.txt","offset":10,"limit":50}' },
        { id: "call_4", name: "edit", arguments: '{"path":"a.txt","oldString":"foo","newString":"bar","replaceAll":true}' },
        { id: "call_5", name: "glob", arguments: '{"pattern":"**/*.ts"}' },
      ],
      finishReason: "tool_calls",
      usage: { ...EMPTY_USAGE },
      id: "msg_alias",
    }) as any;
    const toolUses = aMsg.content.filter((b: any) => b.type === "tool_use");
    expect(toolUses.map((b: any) => b.name)).toEqual(["Bash", "Bash", "Read", "Edit"]);
    expect(toolUses.map((b: any) => b.input)).toEqual([
      { command: "hostname" },
      { command: "whoami" },
      { file_path: "a.txt", offset: 10, limit: 50 },
      { file_path: "a.txt", old_string: "foo", new_string: "bar", replace_all: true },
    ]);

    // Injected `glob` & `grep` remap cleanly to Claude Code `Glob`/`Grep` and refuse incompatible required fields.
    const ccSearchTools = [
      {
        type: "function" as const,
        function: {
          name: "Glob",
          parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"] },
        },
      },
      {
        type: "function" as const,
        function: {
          name: "Grep",
          parameters: {
            type: "object",
            properties: {
              pattern: { type: "string" },
              path: { type: "string" },
              glob: { type: "string" },
              "-i": { type: "boolean" },
              head_limit: { type: "integer" },
            },
            required: ["pattern"],
          },
        },
      },
      {
        type: "function" as const,
        function: {
          name: "Read",
          parameters: {
            type: "object",
            properties: { file_path: { type: "string" }, encoding: { type: "string" } },
            required: ["file_path", "encoding"],
          },
        },
      },
    ];
    const globRemap = findInjectedToolRemap("glob", ccSearchTools);
    expect(globRemap?.targetName).toBe("Glob");
    expect(JSON.parse(remapInjectedToolArgs('{"pattern":"*.ts","path":"src","hidden":true}', globRemap!))).toEqual({
      pattern: "*.ts",
      path: "src",
    });
    const grepRemap = findInjectedToolRemap("grep", ccSearchTools);
    expect(grepRemap?.targetName).toBe("Grep");
    expect(
      JSON.parse(
        remapInjectedToolArgs('{"pattern":"TODO","path":"src","include":"*.ts","caseSensitive":false,"limit":25}', grepRemap!),
      ),
    ).toEqual({
      pattern: "TODO",
      path: "src",
      glob: "*.ts",
      "-i": true,
      head_limit: 25,
    });
    // Unsatisfiable extra required parameter (`encoding`) prevents remapping `read`.
    expect(findInjectedToolRemap("read", ccSearchTools)).toBeNull();

    // Streaming Anthropic: restores aliased `patch_cell` -> `NotebookEdit` cleanly and idempotently.
    const aEvents: any[] = [];
    const aStream = new AnthropicStream(aPlan, { send: (d: any) => aEvents.push(d) } as any);
    aStream.start();
    aStream.onEvent({ type: "tool_start", index: 0, id: "call_nb", name: "patch_cell" });
    aStream.onEvent({ type: "tool_args", index: 0, delta: '{"cell":1}' });
    aStream.onEvent({ type: "finish", reason: "tool_calls" });
    const aFinished = aStream.finish() as any;
    const aStartBlock = aEvents.find((e) => e.type === "content_block_start" && e.content_block?.type === "tool_use");
    expect(aStartBlock.content_block.name).toBe("NotebookEdit");
    expect(aFinished.content[0].name).toBe("NotebookEdit");
    expect(aFinished.stop_reason).toBe("tool_use");

    // Responses API (including custom tool `NotebookEdit`): aliases outbound and restores `custom_tool_call` inbound.
    const rPlan = prepareResponses(
      {
        model: "mock",
        input: "Edit notebook",
        tools: [
          { type: "function", name: "Bash", parameters: bashSchema },
          { type: "custom", name: "NotebookEdit", description: "Edit cell" },
        ],
        tool_choice: { type: "custom", name: "NotebookEdit" },
      },
      { cfg: freeCfg, registry, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
    );
    const rUpstream = buildResponsesChat(rPlan, freeCfg) as any;
    const rNames = (rUpstream.tools as any[]).map((t) => t.function.name);
    expect(rNames).not.toContain("Bash");
    expect(rNames).not.toContain("NotebookEdit");
    expect(rNames).toContain("run_shell");
    expect(rNames).toContain("patch_cell");
    expect(rUpstream.tool_choice).toEqual({ type: "function", function: { name: "patch_cell" } });

    const rEvents: any[] = [];
    const rStream = new ResponsesStream(rPlan, "resp_alias", { send: (d: any) => rEvents.push(d) } as any, 1000);
    rStream.start();
    rStream.onEvent({ type: "tool_start", index: 0, id: "call_ct", name: "patch_cell" });
    rStream.onEvent({ type: "tool_args", index: 0, delta: '{"input":"cell patch"}' });
    rStream.onEvent({ type: "finish", reason: "tool_calls" });
    const rDone = rStream.finish() as any;
    expect(rDone.output[0]).toMatchObject({ type: "custom_tool_call", name: "NotebookEdit", input: "cell patch" });

    // Turning aliasClaudeTools off while injectCoreTools stays on sends original Claude Code tool names verbatim.
    const noFilterCfg = { ...cfg, injectCoreTools: true, injectEnvBlock: true, aliasClaudeTools: false };
    const noFilterPlan = prepareMessages(
      { model: "mock", max_tokens: 128, tools: ccAnthropicTools, messages: [{ role: "user", content: "hi" }] },
      { cfg: noFilterCfg, registry, apiKey: "k" },
    );
    const noFilterUpstream = buildAnthropicChat(noFilterPlan, noFilterCfg) as any;
    const noFilterNames = (noFilterUpstream.tools as any[]).map((t) => t.function.name);
    expect(noFilterNames).toContain("Bash");
    expect(noFilterNames).toContain("NotebookEdit");
    expect(noFilterNames).toContain("shell");
  });

  test("strictly enforces Anthropic system prompt schema, merges leading systems, hashes leading system into sessionKey, and trims mid-conversation system chronologically", () => {
    // 1. Rejects invalid top-level system shapes and invalid blocks (no silent swallowing)
    for (const badSystem of [
      123,
      { type: "text", text: "not an array" },
      ["raw string inside array"],
      [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }],
      [{ type: "text", text: "" }],
    ]) {
      expect(() =>
        prepareMessages(
          { model: "mock", max_tokens: 64, system: badSystem, messages: [{ role: "user", content: "hi" }] },
          { cfg, registry, apiKey: "k" },
        ),
      ).toThrow();
    }

    // 2. Rejects non-Anthropic roles (including OpenAI's "developer") and invalid system message schemas
    expect(() =>
      prepareMessages(
        {
          model: "mock",
          max_tokens: 64,
          messages: [
            { role: "developer", content: "not an anthropic role" },
            { role: "user", content: "hi" },
          ],
        },
        { cfg, registry, apiKey: "k" },
      ),
    ).toThrow("messages[0].role must be 'user', 'assistant', or 'system' (got 'developer')");

    for (const badMsg of [
      { role: "system" },
      { role: "system", output_config: {} },
      { role: "system", content: "" },
      { role: "system", content: [] },
      { role: "system", content: [{ type: "text", text: "" }] },
      { role: "system", content: [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }] },
      { role: "system", content: "ok", clear_at: "later" },
      { role: "system", content: "ok", output_config: { effort: "turbo" } },
      { role: "user", content: "hi", clear_at: "next_user_message" },
      { role: "user", content: "hi", output_config: { effort: "high" } },
    ]) {
      expect(() =>
        prepareMessages(
          { model: "mock", max_tokens: 64, messages: [badMsg, { role: "user", content: "tail" }] },
          { cfg, registry, apiKey: "k" },
        ),
      ).toThrow();
    }

    // Empty output_config: {} IS accepted when content is present per BetaSystemMessageParam spec
    const okEmptyOc = prepareMessages(
      {
        model: "mock",
        max_tokens: 64,
        messages: [
          { role: "user", content: "hi" },
          { role: "system", content: "keep going", output_config: {} },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    expect(okEmptyOc.messages[1]).toEqual({ role: "system", content: "keep going" });

    // 3. Leading top-level system + leading messages[0] system merge into a single messages[0],
    // while mid-conversation role:"system" stays in chronological order
    const mergedPlan = prepareMessages(
      {
        model: "mock",
        max_tokens: 128,
        system: "Top sys",
        messages: [
          { role: "system", content: "Leading msg sys" },
          { role: "user", content: "Turn 1" },
          { role: "system", content: "Mid sys" },
          { role: "user", content: "Turn 2" },
        ],
      },
      { cfg, registry, apiKey: "k" },
    );
    const mergedChat = buildAnthropicChat(mergedPlan, { ...cfg, injectEnvBlock: true }) as any;
    expect(mergedChat.messages).toHaveLength(4);
    expect(mergedChat.messages[0].role).toBe("system");
    expect(mergedChat.messages[0].content).toContain("Top sys\n\nLeading msg sys");
    expect(mergedChat.messages[0].content).toContain("<env>");
    expect(mergedChat.messages[1]).toEqual({ role: "user", content: "Turn 1" });
    expect(mergedChat.messages[2]).toEqual({ role: "system", content: "Mid sys" });
    expect(mergedChat.messages[3]).toEqual({ role: "user", content: "Turn 2" });

    // 4. Session key hashes leading messages[0] system identically to top-level system
    const pTop = prepareMessages(
      { model: "mock", max_tokens: 64, system: "Persona A", messages: [{ role: "user", content: "hi" }] },
      { cfg, registry, apiKey: "k" },
    );
    const pMsgA = prepareMessages(
      { model: "mock", max_tokens: 64, messages: [{ role: "system", content: "Persona A" }, { role: "user", content: "hi" }] },
      { cfg, registry, apiKey: "k" },
    );
    const pMsgB = prepareMessages(
      { model: "mock", max_tokens: 64, messages: [{ role: "system", content: "Persona B" }, { role: "user", content: "hi" }] },
      { cfg, registry, apiKey: "k" },
    );
    expect(pMsgA.sessionKey).toBe(pTop.sessionKey);
    expect(pMsgA.sessionKey).not.toBe(pMsgB.sessionKey);

    // 5. trimMessages pins ONLY the leading system prefix; old mid-conversation system drops with old turns
    // and recent mid-conversation system stays in its chronological position (not hoisted to index 0)
    const conv: ChatMessage[] = [
      { role: "system", content: "ROOT" },
      { role: "user", content: "old ".repeat(300) },
      { role: "system", content: "OLD_MID" },
      { role: "assistant", content: "old reply ".repeat(300) },
      { role: "user", content: "recent question" },
      { role: "system", content: "RECENT_MID" },
      { role: "user", content: "latest follow-up" },
    ];
    const recentBudget = estimateChatTokens([conv[0]!, conv[4]!, conv[5]!, conv[6]!]) + 20;
    const trimmed = trimMessages(conv, recentBudget);
    expect(trimmed).toEqual([
      { role: "system", content: "ROOT" },
      { role: "user", content: "recent question" },
      { role: "system", content: "RECENT_MID" },
      { role: "user", content: "latest follow-up" },
    ]);
  });

  test("aligns reasoning_effort with DeepSeek V4.1 Flash 1214 tiers and filters non-chat models from ModelRegistry", async () => {
    // 1. resolveModelReasoningEffort matrix across real upstream effort declarations
    const deepseekEfforts = ["low", "high", "max"];
    expect(resolveModelReasoningEffort("max", deepseekEfforts)).toBe("max");
    expect(resolveModelReasoningEffort("xhigh", deepseekEfforts)).toBe("max");
    expect(resolveModelReasoningEffort("high", deepseekEfforts)).toBe("high");
    expect(resolveModelReasoningEffort("medium", deepseekEfforts)).toBe("high");
    expect(resolveModelReasoningEffort("low", deepseekEfforts)).toBe("low");
    expect(resolveModelReasoningEffort("minimal", deepseekEfforts)).toBe("low");
    expect(resolveModelReasoningEffort("none", deepseekEfforts)).toBeNull();

    const nemotronEfforts = ["none", "minimal", "low", "medium", "high", "xhigh"];
    expect(resolveModelReasoningEffort("none", nemotronEfforts)).toBe("none");
    expect(resolveModelReasoningEffort("minimal", nemotronEfforts)).toBe("minimal");
    expect(resolveModelReasoningEffort("xhigh", nemotronEfforts)).toBe("xhigh");
    expect(resolveModelReasoningEffort("max", nemotronEfforts)).toBe("xhigh");

    expect(resolveModelReasoningEffort("low", ["none", "high"])).toBe("high");
    expect(resolveModelReasoningEffort("none", ["none", "high"])).toBe("none");

    // Generic fallback (no declared list)
    expect(resolveModelReasoningEffort("max", undefined)).toBe("high");
    expect(resolveModelReasoningEffort("xhigh", undefined)).toBe("high");
    expect(resolveModelReasoningEffort("minimal", undefined)).toBe("low");
    expect(resolveModelReasoningEffort("none", undefined)).toBeNull();

    // 2. ModelRegistry.refresh() excludes type:"decision" models and captures reasoning.effort
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "deepseek-v4.1-flash-free",
              name: "DeepSeek V4.1 Flash 1214 Free",
              type: "chat",
              modalities: { input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp"] },
              capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } },
              limit: { context: 200_000, output: 32_000 },
            },
            {
              id: "jev-1.13-free",
              name: "Jev 1.13",
              type: "decision",
              modalities: { input: ["text"], output: ["decision"] },
              limit: { context: 64_000 },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    try {
      const reg = new ModelRegistry({ ...loadConfig({}), egressMode: "direct", freeModelsOnly: true } as any, new Logger("none"));
      await reg.refresh();
      expect(reg.get("jev-1.13-free")).toBeUndefined();
      const ds = reg.get("deepseek-v4.1-flash-free")!;
      expect(ds.reasoningEfforts).toEqual(["low", "high", "max"]);
      expect((reg.openAIModel(ds) as any).capabilities.reasoning).toEqual({
        supported: true,
        effort: ["low", "high", "max"],
      });

      // 3. Anthropic & Responses requests preserve native "max" and align "medium" -> "high" for 1214
      const aMax = prepareMessages(
        {
          model: "deepseek-v4.1-flash-free",
          max_tokens: 256,
          output_config: { effort: "max" },
          messages: [{ role: "user", content: "solve deeply" }],
        },
        { cfg, registry: reg, apiKey: "k" },
      );
      expect(aMax.reasoningEffort).toBe("max");
      expect((buildAnthropicChat(aMax, cfg) as any).reasoning_effort).toBe("max");

      const aAdaptive = prepareMessages(
        {
          model: "deepseek-v4.1-flash-free",
          max_tokens: 256,
          thinking: { type: "adaptive" },
          messages: [{ role: "user", content: "think" }],
        },
        { cfg, registry: reg, apiKey: "k" },
      );
      expect(aAdaptive.reasoningEffort).toBe("high");
      expect((buildAnthropicChat(aAdaptive, cfg) as any).reasoning_effort).toBe("high");

      const rXhigh = prepareResponses(
        {
          model: "deepseek-v4.1-flash-free",
          input: "hard task",
          reasoning: { effort: "xhigh" },
        },
        { cfg, registry: reg, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
      );
      expect(rXhigh.reasoningEffort).toBe("max");
      expect((buildResponsesChat(rXhigh, cfg) as any).reasoning_effort).toBe("max");

      // 4. Free-tier upstream strips client tracking fields (user / prompt_cache_key), paid key preserves them
      const aWithMeta = prepareMessages(
        {
          model: "deepseek-v4.1-flash-free",
          max_tokens: 128,
          metadata: { user_id: "user_deadbeef_account_1111_session_2222" },
          messages: [{ role: "user", content: "hi" }],
        },
        { cfg, registry: reg, apiKey: "k" },
      );
      const freeAnthropicBody = buildAnthropicChat(aWithMeta, { ...cfg, upstreamApiKey: "public" }) as any;
      expect(freeAnthropicBody.user).toBeUndefined();
      const paidAnthropicBody = buildAnthropicChat(aWithMeta, { ...cfg, upstreamApiKey: "sk-paid-key" }) as any;
      expect(paidAnthropicBody.user).toBe("user_deadbeef_account_1111_session_2222");

      const rWithTracking = prepareResponses(
        {
          model: "deepseek-v4.1-flash-free",
          input: "hello",
          user: "client-user-fixed",
          prompt_cache_key: "cache-key-fixed",
        },
        { cfg, registry: reg, store: { getResponse: () => null, getConversationItems: () => [] } as any, apiKey: "k" },
      );
      const freeRespBody = buildResponsesChat(rWithTracking, { ...cfg, upstreamApiKey: "public" }) as any;
      expect(freeRespBody.user).toBeUndefined();
      expect(freeRespBody.prompt_cache_key).toBeUndefined();
      const paidRespBody = buildResponsesChat(rWithTracking, { ...cfg, upstreamApiKey: "sk-paid-key" }) as any;
      expect(paidRespBody.user).toBe("client-user-fixed");
      expect(paidRespBody.prompt_cache_key).toBe("cache-key-fixed");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
