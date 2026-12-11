import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { AnthropicStream, prepareMessages } from "../src/translate/anthropic.ts";
import { ResponsesStream, prepareResponses } from "../src/translate/responses.ts";
import { decodeBase64Text, estimateChatTokens, trimMessages } from "../src/translate/common.ts";
import type { ChatMessage, UpstreamEvent } from "../src/upstream/types.ts";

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
