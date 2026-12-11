import { describe, expect, test } from "bun:test";
import { parseChatStream } from "../src/upstream/stream.ts";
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
});
