#!/usr/bin/env bun
/**
 * SOCKS5 -> HTTP CONNECT bridge.
 *
 * Bun's fetch() only accepts http:// and https:// proxies. Some providers
 * (IPVanish, for example) only expose SOCKS5 endpoints. This script starts one
 * loopback HTTP CONNECT listener per SOCKS5 upstream so the gateway can use
 * them through its normal proxy pool:
 *
 *   bun scripts/socks5-bridge.ts \
 *     --file proxies-socks5.txt --base-port 19001
 *
 * Each listener is bound to 127.0.0.1 only. The corresponding gateway route is
 * a plain http://127.0.0.1:<port> entry in proxies.txt.
 */
import { createServer, type Server, type Socket } from "node:net";
import { SocksClient } from "socks";

export interface Upstream {
  label: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
  localPort: number;
}

export interface ConnectRequest {
  host: string;
  port: number;
  leftover: Buffer;
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

/** Parse SOCKS5 URL lines into loopback bridge upstream definitions. */
export function parseSocksUpstreams(text: string, basePort: number): Upstream[] {
  if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65535) {
    throw new Error("--base-port must be an integer between 1 and 65535");
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  if (lines.length === 0) {
    throw new Error("no SOCKS5 endpoints found");
  }

  const upstreams: Upstream[] = [];
  for (const [index, line] of lines.entries()) {
    let url: URL;
    let username: string | undefined;
    let password: string | undefined;
    try {
      url = new URL(line);
      username = url.username ? decodeURIComponent(url.username) : undefined;
      password = url.password ? decodeURIComponent(url.password) : undefined;
    } catch {
      throw new Error(`invalid URL or credential encoding on line ${index + 1}`);
    }
    if (url.protocol !== "socks5:" && url.protocol !== "socks5h:") {
      throw new Error(`line ${index + 1} is not socks5:// or socks5h://`);
    }
    const port = Number(url.port || "1080");
    const localPort = basePort + index;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || localPort > 65535) {
      throw new Error(`invalid port on line ${index + 1}`);
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    upstreams.push({
      label: host,
      host,
      port,
      username,
      password,
      localPort,
    });
  }
  return upstreams;
}

/** Parse the request line of an HTTP CONNECT header block. */
export function parseConnectHead(head: string): { host: string; port: number } {
  const first = head.split("\r\n", 1)[0]?.trim() ?? "";
  const match = /^CONNECT\s+(\[[^\]]+\]|[^\s:]+):(\d{1,5})\s+HTTP\/1\.[01]$/i.exec(first);
  if (!match) {
    throw new Error(`unsupported proxy request: ${first.slice(0, 80)}`);
  }
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("invalid destination port");
  }
  return { host: match[1]!, port };
}

function sendError(socket: Socket, status: number, reason: string): void {
  if (socket.destroyed || !socket.writable) return;
  if (socket.listenerCount("error") === 0) {
    socket.on("error", () => {
      if (!socket.destroyed) socket.destroy();
    });
  }
  const body = `${reason}\n`;
  // Tunnel was never established; revert allowHalfOpen so TCP FIN tears down
  // cleanly without racing an immediate RST against unread error bytes.
  (socket as { allowHalfOpen?: boolean }).allowHalfOpen = false;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const killTimer = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, 2_000);
  killTimer.unref();
  timers.push(killTimer);
  socket.once("close", () => {
    for (const t of timers) clearTimeout(t);
  });
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: text/plain\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
      body,
    () => {
      const grace = setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
      }, 50);
      grace.unref();
      timers.push(grace);
    },
  );
}

/** Read exactly one HTTP CONNECT request, leaving any pipelined bytes intact. */
export function readConnect(socket: Socket): Promise<ConnectRequest> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error("CONNECT header timeout")), 15_000);

    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("error", onError);
      socket.off("close", onClose);
    };

    const finish = (err: Error | null, request?: ConnectRequest): void => {
      cleanup();
      // Stop flowing mode before piping the socket. Any bytes that arrived
      // after the header are preserved in request.leftover.
      socket.pause();
      if (err) reject(err);
      else resolve(request!);
    };

    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) {
        if (buffer.length > 32 * 1024) {
          finish(new Error("CONNECT header too large"));
        }
        return;
      }
      if (end > 32 * 1024) {
        finish(new Error("CONNECT header too large"));
        return;
      }

      const head = buffer.subarray(0, end).toString("latin1");
      try {
        const { host, port } = parseConnectHead(head);
        finish(null, { host, port, leftover: buffer.subarray(end + 4) });
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const onError = (err: Error): void => finish(err);
    const onEnd = (): void => finish(new Error("client closed before CONNECT"));
    const onClose = (): void => finish(new Error("client closed before CONNECT"));

    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

export type SocksConnector = typeof SocksClient.createConnection;

function waitForDrainOrClose(target: Socket, peer: Socket): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      target.off("drain", done);
      target.off("close", done);
      target.off("error", done);
      peer.off("close", done);
      peer.off("error", done);
      resolve();
    };
    target.once("drain", done);
    target.once("close", done);
    target.once("error", done);
    peer.once("close", done);
    peer.once("error", done);
  });
}

export async function handleConnection(
  client: Socket,
  upstream: Upstream,
  idleTimeoutMs = 300_000,
  connectSocks: SocksConnector = SocksClient.createConnection,
): Promise<void> {
  // Bun's node:net createServer({ allowHalfOpen: true }) does not propagate
  // allowHalfOpen to accepted sockets; set it explicitly so client FIN leaves
  // the writable half open for the upstream response.
  (client as { allowHalfOpen?: boolean }).allowHalfOpen = true;
  client.setNoDelay(true);

  let clientClosed = client.destroyed;
  let remote: Socket | null = null;
  const closeBoth = (): void => {
    clientClosed = true;
    if (!client.destroyed) client.destroy();
    if (remote && !remote.destroyed) remote.destroy();
  };
  client.on("error", closeBoth);

  let request: ConnectRequest;
  try {
    request = await readConnect(client);
  } catch (err) {
    console.error(
      `[bridge] ${upstream.label}: rejected request: ${err instanceof Error ? err.message : String(err)}`,
    );
    sendError(client, 400, "Bad Request");
    return;
  }

  client.on("close", closeBoth);
  if (clientClosed || client.destroyed) return;

  try {
    const result = await connectSocks({
      proxy: {
        host: upstream.host,
        port: upstream.port,
        type: 5,
        userId: upstream.username,
        password: upstream.password,
      },
      command: "connect",
      destination: { host: request.host.replace(/^\[|\]$/g, ""), port: request.port },
      timeout: 20_000,
    });
    remote = result.socket;
  } catch (err) {
    console.error(
      `[bridge] ${upstream.label}: ${request.host}:${request.port} failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    sendError(client, 502, "Bad Gateway");
    return;
  }

  if (clientClosed || client.destroyed) {
    remote.destroy();
    return;
  }

  (remote as { allowHalfOpen?: boolean }).allowHalfOpen = true;
  remote.on("error", closeBoth);
  remote.on("close", (hadError) => {
    if (hadError || !remote?.readableEnded) {
      closeBoth();
      return;
    }
    if (client.destroyed) return;
    if (client.writableFinished) {
      client.destroy();
    } else {
      client.once("finish", () => {
        if (!client.destroyed) client.destroy();
      });
    }
  });
  remote.setNoDelay(true);
  client.setKeepAlive(true, 30_000);
  remote.setKeepAlive(true, 30_000);
  if (idleTimeoutMs > 0) {
    client.setTimeout(idleTimeoutMs, closeBoth);
    remote.setTimeout(idleTimeoutMs, closeBoth);
  }
  if (!client.destroyed && client.writable) {
    client.write(
      "HTTP/1.1 200 Connection Established\r\n" +
        "Proxy-Agent: opencode-socks5-bridge\r\n\r\n",
    );
  }

  remote.pipe(client);
  let bytesFromClient = request.leftover.length;
  if (request.leftover.length > 0 && !remote.destroyed && remote.writable) {
    const canContinue = remote.write(request.leftover);
    if (!canContinue) {
      await waitForDrainOrClose(remote, client);
    }
  }
  if (clientClosed || client.destroyed || remote.destroyed) {
    closeBoth();
    return;
  }

  client.on("data", (chunk: Buffer) => {
    bytesFromClient += chunk.length;
  });
  client.once("end", () => {
    // A CONNECT client that sends FIN with zero tunneled bytes disconnected
    // before using the tunnel; close immediately instead of holding remote open.
    if (bytesFromClient === 0) closeBoth();
  });

  // Use { end: false } because Bun's node:net Socket.end() closes both directions;
  // keeping remote open lets a half-closing client receive the full response, while
  // client "close"/"error" and idleTimeoutMs still tear down remote.
  client.pipe(remote, { end: false });
}

async function main(): Promise<void> {
  const file = arg("file", "proxies-socks5.txt");
  const basePort = Number(arg("base-port", "19001"));
  const idleTimeoutMs = Number(arg("idle-timeout-ms", "300000"));
  if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65535) {
    console.error("[bridge] --base-port must be an integer between 1 and 65535");
    process.exit(1);
  }
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
    console.error("[bridge] --idle-timeout-ms must be a non-negative number");
    process.exit(1);
  }

  let text: string;
  try {
    text = await Bun.file(file).text();
  } catch (err) {
    console.error(`[bridge] cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  let upstreams: Upstream[];
  try {
    upstreams = parseSocksUpstreams(text, basePort);
  } catch (err) {
    console.error(`[bridge] ${file}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const servers: Server[] = upstreams.map((upstream) => {
    const server = createServer({ allowHalfOpen: true }, (client) => {
      void handleConnection(client, upstream, idleTimeoutMs);
    });
    server.on("error", (err) => {
      console.error(
        `[bridge] listener ${upstream.localPort} error: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    return server;
  });

  try {
    await Promise.all(
      servers.map(
        (server, index) =>
          new Promise<void>((resolve, reject) => {
            const onError = (err: Error): void => {
              server.off("listening", onListening);
              reject(err);
            };
            const onListening = (): void => {
              server.off("error", onError);
              resolve();
            };
            server.once("error", onError);
            server.once("listening", onListening);
            server.listen(upstreams[index]!.localPort, "127.0.0.1");
          }),
      ),
    );
  } catch (err) {
    for (const server of servers) server.close();
    console.error(`[bridge] failed to start: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  console.log(
    `[bridge] ready: ${upstreams.length} SOCKS5 upstreams on 127.0.0.1:${basePort}-${
      basePort + upstreams.length - 1
    }`,
  );
  for (const upstream of upstreams) {
    console.log(`[bridge] ${upstream.host}:${upstream.port} -> 127.0.0.1:${upstream.localPort}`);
  }

  let closing = false;
  function shutdown(signal: string): void {
    if (closing) return;
    closing = true;
    console.log(`[bridge] shutting down (${signal})`);
    for (const server of servers) server.close();
    setTimeout(() => process.exit(0), 100);
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (import.meta.main) {
  await main();
}
