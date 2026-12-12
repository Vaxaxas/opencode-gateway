import { describe, expect, test } from "bun:test";
import { collectEvents, parseChatCompletion, parseChatStream } from "../src/upstream/stream.ts";
import { readSse } from "../src/util/sse.ts";

function bodyFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function sseResponse(chunks: string[], contentType = "text/event-stream"): Response {
  return new Response(bodyFromChunks(chunks), {
    status: 200,
    headers: { "content-type": contentType },
  });
}

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

const opts = { chunkTimeoutMs: 1000, totalTimeoutMs: 5000 };

describe("SSE parser", () => {
  test("normalizes CRLF split across chunks", async () => {
    const body = bodyFromChunks([
      'data: {"a":1}\r',
      "\n\r",
      '\ndata: {"b":2}\r\n\r\n',
    ]);
    const events: Array<{ data: string }> = [];
    for await (const event of readSse(body, opts)) events.push(event);
    expect(events).toHaveLength(2);
    expect(JSON.parse(events[0]!.data)).toEqual({ a: 1 });
    expect(JSON.parse(events[1]!.data)).toEqual({ b: 2 });
  });
});

describe("Chat Completions stream validation", () => {
  test("rejects a 200 HTML response with no SSE data", async () => {
    const res = sseResponse(["<html>proxy login required</html>"], "text/html");
    await expect(collect(parseChatStream(res, opts))).rejects.toThrow("no SSE data");
  });

  test("rejects a stream that ends before a finish reason or [DONE]", async () => {
    const res = sseResponse([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`,
    ]);
    await expect(collect(parseChatStream(res, opts))).rejects.toThrow("before completion");
  });

  test("accepts a finish reason without a [DONE] sentinel", async () => {
    const res = sseResponse([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    ]);
    const events = await collect(parseChatStream(res, opts));
    expect(events.some((e) => e.type === "text" && e.text === "ok")).toBe(true);
    expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  });

  test("buffers tool_args until tool_start and adopts late real tool id", async () => {
    const res = sseResponse([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"a":' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_real", function: { name: "lookup", arguments: "1}" } }] }, finish_reason: "tool_calls" }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    const events = await collect(parseChatStream(res, opts));
    const startIdx = events.findIndex((e) => e.type === "tool_start");
    const firstArgIdx = events.findIndex((e) => e.type === "tool_args");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(firstArgIdx).toBeGreaterThan(startIdx);

    const collected = collectEvents(events);
    expect(collected.toolCalls).toEqual([{ id: "call_real", name: "lookup", arguments: '{"a":1}' }]);
    expect(collected.finishReason).toBe("tool_calls");
  });

  test("flushes buffered tool_args on stream end even if tool name never arrived", async () => {
    const res = sseResponse([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", function: { arguments: '{"x":2}' } }] }, finish_reason: "tool_calls" }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    const collected = collectEvents(await collect(parseChatStream(res, opts)));
    expect(collected.toolCalls).toEqual([{ id: "call_1", name: "", arguments: '{"x":2}' }]);
  });

  test("normalizes negative/NaN tool_calls index and avoids tool_calls finish on empty unstarted tool delta", async () => {
    const resNeg = sseResponse([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: -1, id: "call_neg", function: { name: "ping", arguments: "{}" } }] }, finish_reason: "tool_calls" }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    const collectedNeg = collectEvents(await collect(parseChatStream(resNeg, opts)));
    expect(collectedNeg.toolCalls).toEqual([{ id: "call_neg", name: "ping", arguments: "{}" }]);

    const resEmpty = sseResponse([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "", arguments: "" } }], content: "hi" } }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    const eventsEmpty = await collect(parseChatStream(resEmpty, opts));
    expect(eventsEmpty.at(-1)).toEqual({ type: "finish", reason: "stop" });
  });

  test("parseChatCompletion mints non-empty id when upstream returns empty string tool id", () => {
    const events = Array.from(
      parseChatCompletion({
        choices: [
          {
            message: {
              tool_calls: [{ id: "", function: { name: "ping", arguments: "{}" } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
    );
    const start = events.find((e) => e.type === "tool_start") as { id: string } | undefined;
    expect(start).toBeDefined();
    expect(start!.id.length).toBeGreaterThan(0);
    expect(start!.id.startsWith("call_")).toBe(true);
  });
});
