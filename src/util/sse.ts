export interface WireEvent {
  event?: string;
  data: string;
}

export class SseWriter {
  private readonly encoder = new TextEncoder();
  private heartbeat?: ReturnType<typeof setInterval>;
  private done = false;

  constructor(
    private readonly controller: ReadableStreamDefaultController<Uint8Array>,
    private readonly heartbeatMs = 15_000,
  ) {
    if (heartbeatMs > 0) {
      this.heartbeat = setInterval(() => this.comment("ping"), heartbeatMs);
    }
  }

  send(data: unknown, event?: string): void {
    if (this.done) return;
    let payload = "";
    if (event) payload += `event: ${event}\n`;
    payload += `data: ${JSON.stringify(data)}\n\n`;
    this.raw(payload);
  }

  raw(text: string): void {
    if (this.done) return;
    try {
      this.controller.enqueue(this.encoder.encode(text));
    } catch {
      this.done = true;
      if (this.heartbeat) clearInterval(this.heartbeat);
    }
  }

  comment(text: string): void {
    this.raw(`: ${text}\n\n`);
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    try {
      this.controller.close();
    } catch {
      // already closed by the client
    }
  }

  abort(): void {
    if (this.done) return;
    this.done = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    try {
      this.controller.error(new Error("stream aborted"));
    } catch {
      // already closed
    }
  }
}

export function sseResponse(
  handler: (writer: SseWriter, signal: AbortSignal) => Promise<void>,
  opts: { heartbeatMs?: number; onCancel?: () => void } = {},
): Response {
  const controller = new AbortController();
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const writer = new SseWriter(ctrl, opts.heartbeatMs);
      try {
        await handler(writer, controller.signal);
      } catch (err) {
        if (!controller.signal.aborted) {
          const message = err instanceof Error ? err.message : String(err);
          writer.send({ type: "error", error: { type: "api_error", message } });
        }
      } finally {
        writer.close();
      }
    },
    cancel() {
      controller.abort();
      opts.onCancel?.();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

export async function* readSse(
  body: ReadableStream<Uint8Array>,
  opts: { signal?: AbortSignal; chunkTimeoutMs: number; totalTimeoutMs: number; abort?: () => void },
): AsyncGenerator<WireEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + opts.totalTimeoutMs;
  let completed = false;

  try {
    while (true) {
      if (opts.signal?.aborted) throw new Error("aborted");
      const remainingTotal = deadline - Date.now();
      if (remainingTotal <= 0) throw new Error("upstream total timeout");
      const isTotal = remainingTotal <= opts.chunkTimeoutMs;
      const timeout = Math.max(1, isTotal ? remainingTotal : opts.chunkTimeoutMs);

      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const readPromise = reader.read();
      readPromise.catch(() => {});
      const racers: Array<Promise<Awaited<ReturnType<typeof reader.read>>>> = [
        readPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            opts.abort?.();
            reject(new Error(isTotal ? "upstream total timeout" : "upstream chunk timeout"));
          }, timeout);
        }),
      ];
      if (opts.signal) {
        racers.push(
          new Promise<never>((_, reject) => {
            if (opts.signal!.aborted) {
              opts.abort?.();
              reject(new Error("aborted"));
              return;
            }
            onAbort = () => {
              opts.abort?.();
              reject(new Error("aborted"));
            };
            opts.signal!.addEventListener("abort", onAbort, { once: true });
          }),
        );
      }

      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await Promise.race(racers);
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
      }

      if (result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      buffer = normalizeSseBuffer(buffer);

      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const parsed = parseSseBlock(buffer.slice(0, sep));
        buffer = buffer.slice(sep + 2);
        if (parsed) yield parsed;
      }
    }

    buffer += decoder.decode();
    buffer = normalizeSseBuffer(buffer, true);
    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const parsed = parseSseBlock(buffer.slice(0, sep));
      buffer = buffer.slice(sep + 2);
      if (parsed) yield parsed;
    }
    if (buffer.trim()) {
      const parsed = parseSseBlock(buffer);
      if (parsed) yield parsed;
    }
    completed = true;
  } finally {
    if (!completed) {
      void reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function parseSseBlock(block: string): WireEvent | null {
  if (!block.trim()) return null;
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      const raw = line.slice(5);
      dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
    }
  }
  return dataLines.length > 0 ? { event, data: dataLines.join("\n") } : null;
}

/**
 * Normalize SSE line endings. A CRLF can be split across network chunks, so a
 * trailing CR is held until the next chunk instead of being turned into a
 * standalone LF (which would prevent the event delimiter from being found).
 */
function normalizeSseBuffer(buffer: string, final = false): string {
  const heldCr = !final && buffer.endsWith("\r");
  const body = heldCr ? buffer.slice(0, -1) : buffer;
  const normalized = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return heldCr ? `${normalized}\r` : normalized;
}

