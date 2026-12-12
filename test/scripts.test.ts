import { describe, expect, test } from "bun:test";
import { createServer, connect, type Socket } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  handleConnection,
  parseConnectHead,
  parseSocksUpstreams,
  readConnect,
  type Upstream,
} from "../scripts/socks5-bridge.ts";
import {
  nextRestartDelayMs,
  parseAppendLines,
  parseIntFlag,
  pickServers,
  resolveWireproxyBin,
  stopSupervisedChildren,
  type ServerEntry,
} from "../scripts/ipvanish-wg.ts";
import { parseSseText } from "../scripts/probe-upstream.ts";
import { parseConcurrency, probeWithDeadline } from "../scripts/verify-proxies.ts";
import { loadConfig } from "../src/config.ts";

function onceEvent(emitter: NodeJS.EventEmitter, event: string): Promise<void> {
  return new Promise((resolve) => {
    emitter.once(event, () => resolve());
  });
}

async function makeSocketPair(allowHalfOpen = false): Promise<{
  clientSide: Socket;
  serverSide: Socket;
  close: () => Promise<void>;
}> {
  let serverSide!: Socket;
  const server = createServer({ allowHalfOpen });
  const accepted = new Promise<void>((resolve) => {
    server.once("connection", (s) => {
      serverSide = s;
      resolve();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const clientSide = connect(addr.port, "127.0.0.1");
  await Promise.all([
    new Promise<void>((resolve) => clientSide.once("connect", resolve)),
    accepted,
  ]);
  let clientClosed = false;
  let serverClosed = false;
  serverSide.once("close", () => {
    serverClosed = true;
  });
  clientSide.once("close", () => {
    clientClosed = true;
  });
  return {
    clientSide,
    serverSide,
    close: async () => {
      const closeSock = (sock: Socket, isClosed: () => boolean): Promise<void> =>
        isClosed()
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 250);
              sock.once("close", () => {
                clearTimeout(t);
                resolve();
              });
              if (!sock.destroyed) sock.destroy();
            });
      await Promise.all([
        closeSock(clientSide, () => clientClosed),
        closeSock(serverSide, () => serverClosed),
      ]);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("socks5-bridge helpers", () => {
  test("parseSocksUpstreams decodes credentials and rejects malformed URLs/encoding", () => {
    const upstreams = parseSocksUpstreams(
      "# comment\nsocks5://user%40a:p%23ss@mel.example.com\nsocks5h://[::1]:1081\n",
      19001,
    );
    expect(upstreams).toEqual([
      {
        label: "mel.example.com",
        host: "mel.example.com",
        port: 1080,
        username: "user@a",
        password: "p#ss",
        localPort: 19001,
      },
      {
        label: "::1",
        host: "::1",
        port: 1081,
        username: undefined,
        password: undefined,
        localPort: 19002,
      },
    ]);

    expect(() => parseSocksUpstreams("socks5://%ZZ:pass@host:1080", 19001)).toThrow("invalid URL");
    expect(() => parseSocksUpstreams("http://host:8080", 19001)).toThrow("not socks5://");
    expect(() => parseSocksUpstreams("socks5://host:1080", 65536)).toThrow("--base-port");
    expect(() => parseSocksUpstreams("socks5://a:1080\nsocks5://b:1080", 65535)).toThrow("invalid port");
  });

  test("parseConnectHead parses host/IPv6 targets and rejects invalid requests", () => {
    expect(parseConnectHead("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443")).toEqual({
      host: "example.com",
      port: 443,
    });
    expect(parseConnectHead("CONNECT [2001:db8::1]:8443 HTTP/1.0")).toEqual({
      host: "[2001:db8::1]",
      port: 8443,
    });
    expect(() => parseConnectHead("GET / HTTP/1.1")).toThrow("unsupported proxy request");
    expect(() => parseConnectHead("CONNECT example.com:0 HTTP/1.1")).toThrow("invalid destination port");
    expect(() => parseConnectHead("CONNECT example.com:70000 HTTP/1.1")).toThrow("invalid destination port");
  });

  test("handleConnection destroys remote socket without crashing if client disconnects mid-handshake", async () => {
    const clientPair = await makeSocketPair(true);
    const remotePair = await makeSocketPair();
    const upstream: Upstream = { label: "u", host: "127.0.0.1", port: 1080, localPort: 19001 };

    let resolveSocks!: (res: { socket: Socket }) => void;
    let socksStarted!: () => void;
    const socksGate = new Promise<void>((r) => {
      socksStarted = r;
    });
    const socksPromise = new Promise<{ socket: Socket }>((r) => {
      resolveSocks = r;
    });

    const handled = handleConnection(
      clientPair.serverSide,
      upstream,
      30_000,
      (() => {
        socksStarted();
        return socksPromise;
      }) as any,
    );

    clientPair.clientSide.write("CONNECT example.com:443 HTTP/1.1\r\n\r\n");
    await socksGate;

    // Simulate client socket error/reset while SOCKS5 handshake is still pending.
    const serverClosed = onceEvent(clientPair.serverSide, "close");
    clientPair.serverSide.destroy(new Error("ECONNRESET"));
    await serverClosed;

    resolveSocks({ socket: remotePair.serverSide });
    await handled;

    expect(remotePair.serverSide.destroyed).toBe(true);
    await clientPair.close();
    await remotePair.close();
  });

  test("handleConnection closes remote when peer disconnects while paused during handshake", async () => {
    const clientPair = await makeSocketPair(true);
    const remotePair = await makeSocketPair();
    const upstream: Upstream = { label: "u", host: "127.0.0.1", port: 1080, localPort: 19001 };

    let resolveSocks!: (res: { socket: Socket }) => void;
    let socksStarted!: () => void;
    const socksGate = new Promise<void>((r) => {
      socksStarted = r;
    });
    const socksPromise = new Promise<{ socket: Socket }>((r) => {
      resolveSocks = r;
    });

    const handled = handleConnection(
      clientPair.serverSide,
      upstream,
      30_000,
      (() => {
        socksStarted();
        return socksPromise;
      }) as any,
    );

    clientPair.clientSide.write("CONNECT example.com:443 HTTP/1.1\r\n\r\n");
    await socksGate;

    const remoteClosed = onceEvent(remotePair.serverSide, "close");
    clientPair.clientSide.destroy();
    resolveSocks({ socket: remotePair.serverSide });
    await handled;
    await remoteClosed;

    expect(remotePair.serverSide.destroyed).toBe(true);
    await clientPair.close();
    await remotePair.close();
  });

  test("handleConnection forwards pipelined leftover bytes and 200 Connection Established", async () => {
    const clientPair = await makeSocketPair(true);
    const remotePair = await makeSocketPair();
    const upstream: Upstream = { label: "u", host: "127.0.0.1", port: 1080, localPort: 19001 };

    const receivedRemote: Buffer[] = [];
    const remoteDataDone = new Promise<void>((resolve) => {
      remotePair.clientSide.on("data", (d) => {
        receivedRemote.push(Buffer.isBuffer(d) ? d : Buffer.from(d));
        if (Buffer.concat(receivedRemote).length >= 5) resolve();
      });
    });

    const receivedClient: Buffer[] = [];
    const clientDataDone = new Promise<void>((resolve) => {
      clientPair.clientSide.on("data", (d) => {
        receivedClient.push(Buffer.isBuffer(d) ? d : Buffer.from(d));
        if (Buffer.concat(receivedClient).toString("utf8").includes("\r\n\r\n")) resolve();
      });
    });

    const handled = handleConnection(
      clientPair.serverSide,
      upstream,
      30_000,
      (async () => ({ socket: remotePair.serverSide })) as any,
    );

    clientPair.clientSide.write("CONNECT example.com:443 HTTP/1.1\r\n\r\nHELLO");
    await handled;
    await Promise.all([clientDataDone, remoteDataDone]);

    expect(Buffer.concat(receivedClient).toString("utf8")).toContain("200 Connection Established");
    expect(Buffer.concat(receivedRemote).toString("utf8")).toBe("HELLO");

    await clientPair.close();
    await remotePair.close();
  });

  test("handleConnection preserves TCP half-close until upstream finishes responding", async () => {
    const remotePair = await makeSocketPair(true);
    (remotePair.serverSide as { allowHalfOpen?: boolean }).allowHalfOpen = true;
    (remotePair.clientSide as { allowHalfOpen?: boolean }).allowHalfOpen = true;
    const upstream: Upstream = { label: "u", host: "127.0.0.1", port: 1080, localPort: 19001 };

    let handled: Promise<void> | undefined;
    const bridgeServer = createServer({ allowHalfOpen: true }, (serverSock) => {
      handled = handleConnection(
        serverSock,
        upstream,
        30_000,
        (async () => ({ socket: remotePair.serverSide })) as any,
      );
    });
    try {
      const remoteChunks: Buffer[] = [];
      let replied = false;
      remotePair.clientSide.on("data", (d) => {
        remoteChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d));
        if (!replied && Buffer.concat(remoteChunks).toString("utf8").includes("REQ")) {
          replied = true;
          setTimeout(() => remotePair.clientSide.end("RESPONSE_AFTER_EOF"), 25);
        }
      });

      await new Promise<void>((resolve) => bridgeServer.listen(0, "127.0.0.1", resolve));
      const bridgePort = (bridgeServer.address() as { port: number }).port;

      const clientChunks: Buffer[] = [];
      let resolveClientClosed!: () => void;
      const clientClosed = new Promise<void>((resolve) => {
        resolveClientClosed = resolve;
      });

      const bunClient = await Bun.connect({
        hostname: "127.0.0.1",
        port: bridgePort,
        socket: {
          data(_sock, chunk) {
            clientChunks.push(Buffer.from(chunk));
          },
          close() {
            resolveClientClosed();
          },
        },
      });

      bunClient.write("CONNECT example.com:443 HTTP/1.1\r\n\r\nREQ");
      bunClient.shutdown();
      await handled;
      await clientClosed;

      expect(Buffer.concat(remoteChunks).toString("utf8")).toBe("REQ");
      const responseText = Buffer.concat(clientChunks).toString("utf8");
      expect(responseText).toContain("200 Connection Established");
      expect(responseText).toContain("RESPONSE_AFTER_EOF");
    } finally {
      await remotePair.close();
      await new Promise<void>((resolve) => bridgeServer.close(() => resolve()));
    }
  });

  test("handleConnection handles socket error after rejected CONNECT and returns 502 on SOCKS failure", async () => {
    const badPair = await makeSocketPair(true);
    const upstream: Upstream = { label: "u", host: "127.0.0.1", port: 1080, localPort: 19001 };

    try {
      const clientChunks: Buffer[] = [];
      const got400 = new Promise<void>((resolve) => {
        badPair.clientSide.on("data", (d) => {
          clientChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d));
          if (Buffer.concat(clientChunks).toString("utf8").includes("400 Bad Request")) resolve();
        });
      });
      const handledBad = handleConnection(badPair.serverSide, upstream, 30_000);
      badPair.clientSide.write("GET / HTTP/1.1\r\n\r\n");
      await handledBad;
      await got400;

      // Emitting an error on the rejected server socket after sendError must not crash the process.
      expect(badPair.serverSide.listenerCount("error")).toBeGreaterThan(0);
      expect(() => badPair.serverSide.emit("error", new Error("EPIPE"))).not.toThrow();
    } finally {
      await badPair.close();
    }

    const failPair = await makeSocketPair(true);
    try {
      const failChunks: Buffer[] = [];
      failPair.clientSide.on("data", (d) => failChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
      const failClosed = onceEvent(failPair.clientSide, "close");
      const serverClosed = onceEvent(failPair.serverSide, "close");
      const handledFail = handleConnection(
        failPair.serverSide,
        upstream,
        30_000,
        (async () => {
          throw new Error("socks refused");
        }) as any,
      );
      failPair.clientSide.write("CONNECT example.com:443 HTTP/1.1\r\n\r\n");
      await handledFail;
      await Promise.all([failClosed, serverClosed]);
      expect(Buffer.concat(failChunks).toString("utf8")).toContain("502 Bad Gateway");
    } finally {
      await failPair.close();
    }
  });

  test("handleConnection flushes large leftover payloads under backpressure and readConnect stops on FIN", async () => {
    const clientPair = await makeSocketPair(true);
    const remotePair = await makeSocketPair();
    const upstream: Upstream = { label: "u", host: "127.0.0.1", port: 1080, localPort: 19001 };

    try {
      clientPair.clientSide.resume();

      const leftoverPayload = Buffer.alloc(8 * 1024, 65);
      const followup = Buffer.from("AFTER");
      const received: Buffer[] = [];
      const gotLeftover = new Promise<void>((resolve) => {
        remotePair.clientSide.on("data", (d) => {
          received.push(Buffer.isBuffer(d) ? d : Buffer.from(d));
          if (Buffer.concat(received).length >= leftoverPayload.length) resolve();
        });
      });
      const gotAll = new Promise<void>((resolve) => {
        remotePair.clientSide.on("data", () => {
          if (Buffer.concat(received).length >= leftoverPayload.length + followup.length) resolve();
        });
      });

      const origWrite = remotePair.serverSide.write.bind(remotePair.serverSide);
      let backpressuredOnce = false;
      (remotePair.serverSide as { write: typeof remotePair.serverSide.write }).write = ((
        chunk: any,
        ...rest: any[]
      ) => {
        if (!backpressuredOnce) {
          backpressuredOnce = true;
          origWrite(chunk, ...rest);
          return false;
        }
        return origWrite(chunk, ...rest);
      }) as typeof remotePair.serverSide.write;

      const handled = handleConnection(
        clientPair.serverSide,
        upstream,
        30_000,
        (async () => ({ socket: remotePair.serverSide })) as any,
      );
      let settled = false;
      void handled.then(() => {
        settled = true;
      });

      clientPair.clientSide.write(
        Buffer.concat([Buffer.from("CONNECT example.com:443 HTTP/1.1\r\n\r\n"), leftoverPayload]),
      );
      await gotLeftover;
      clientPair.clientSide.write(followup);
      await Bun.sleep(20);
      expect(backpressuredOnce).toBe(true);
      expect(settled).toBe(false);
      expect(Buffer.concat(received).length).toBe(leftoverPayload.length);

      remotePair.serverSide.emit("drain");
      await handled;
      await gotAll;
      const total = Buffer.concat(received);
      expect(total.length).toBe(leftoverPayload.length + followup.length);
      expect(total.subarray(leftoverPayload.length).toString("utf8")).toBe("AFTER");
    } finally {
      await clientPair.close();
      await remotePair.close();
    }

    const finPair = await makeSocketPair(true);
    try {
      const reqPromise = readConnect(finPair.serverSide);
      finPair.clientSide.end("CONNECT partial");
      await expect(reqPromise).rejects.toThrow("client closed before CONNECT");
    } finally {
      await finPair.close();
    }
  });
});

describe("ipvanish-wg helpers", () => {
  const sampleServers: ServerEntry[] = [
    { name: "cz-prg-a01.ipvanish.com", city: "Prague", country: "CZ", ip_address: "198.51.100.10", capacity: 5, maintenance: false, pop: "prg" },
    { name: "cz-prg-a02.ipvanish.com", city: "Prague", country: "CZ", ip_address: "198.51.100.11", capacity: 6, maintenance: false, pop: "prg" },
    { name: "cz-brq-a01.ipvanish.com", city: "Brno", country: "CZ", ip_address: "198.51.101.10", capacity: 9, maintenance: false, pop: "brq" },
    { name: "de-fra-a01.ipvanish.com", city: "Frankfurt", country: "DE", ip_address: "203.0.113.10", capacity: 7, maintenance: false, pop: "fra" },
    { name: "de-fra-a02.ipvanish.com", city: "Frankfurt", country: "DE", ip_address: "203.0.114.10", capacity: 25, maintenance: false, pop: "fra" },
    { name: "at-vie-a01.ipvanish.com", city: "Vienna", country: "AT", ip_address: "192.0.2.10", capacity: 4, maintenance: true, pop: "vie" },
  ];

  test("pickServers spreads across countries, cities, and /24 subnets while honoring exclusions", () => {
    const picked = pickServers(sampleServers, {
      count: 3,
      excludeHosts: new Set(["cz-prg-a01"]),
      excludeSubnets: new Set(),
      maxCapacity: 18,
    });
    expect(picked.map((s) => s.name)).toEqual([
      "cz-prg-a02.ipvanish.com",
      "de-fra-a01.ipvanish.com",
      "cz-brq-a01.ipvanish.com",
    ]);
  });

  test("parseIntFlag validates bounds and rejects NaN", () => {
    expect(parseIntFlag("6", "count", 1)).toBe(6);
    expect(parseIntFlag("25501", "base-port", 1, 65535)).toBe(25501);
    expect(() => parseIntFlag("abc", "count", 1)).toThrow("--count");
    expect(() => parseIntFlag("0", "base-port", 1, 65535)).toThrow("--base-port");
    expect(() => parseIntFlag("65536", "base-port", 1, 65535)).toThrow("--base-port");
    expect(() => parseIntFlag("1.5", "delay-ms", 0)).toThrow("--delay-ms");
  });

  test("parseAppendLines extracts max loopback port, ignores external ports, handles url|country, and preserves comments", () => {
    const parsed = parseAppendLines(
      [
        "# Managed",
        "# custom comment",
        "wg-cz-prg-a01|http://127.0.0.1:25501|CZ|1",
        "http://127.0.0.1:25502|AT",
        "ext-proxy|https://proxy.example.com:65535|US|2",
        "wg-de-fra-a01|http://127.0.0.1:25504|DE|1",
        "",
      ].join("\n"),
    );
    expect(parsed.existing.length).toBe(4);
    expect(parsed.rawLines).toContain("# custom comment");
    expect(parsed.maxPort).toBe(25504);
    expect(parsed.usedPorts).toEqual(new Set([25501, 25502, 25504]));
    expect(parsed.existingHosts).toEqual([
      "cz-prg-a01",
      "cz-prg-a01.ipvanish.com",
      "de-fra-a01",
      "de-fra-a01.ipvanish.com",
    ]);
  });

  test("resolveWireproxyBin validates binary presence and stopSupervisedChildren escalates to SIGKILL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-gw-wp-"));
    try {
      const dummyBin = join(dir, "wireproxy-dummy");
      writeFileSync(dummyBin, "dummy", "utf8");
      expect(resolveWireproxyBin(dummyBin)).toBe(dummyBin);
      expect(() => resolveWireproxyBin(join(dir, "missing-bin"))).toThrow("not found");
      expect(resolveWireproxyBin("wireproxy", () => dummyBin)).toBe(dummyBin);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const signals: Array<string | number | undefined> = [];
    let resolveExited!: (code: number) => void;
    const hungProc = {
      exited: new Promise<number>((resolve) => {
        resolveExited = resolve;
      }),
      kill: (sig?: string | number) => {
        signals.push(sig);
        if (sig === "SIGKILL") resolveExited(137);
      },
    };
    const procs = new Set([hungProc as any]);
    const timers = new Set<ReturnType<typeof setTimeout>>([setTimeout(() => {}, 60_000)]);
    await stopSupervisedChildren(procs, timers, 30);
    expect(timers.size).toBe(0);
    expect(signals).toEqual([undefined, "SIGKILL"]);
  });

  test("nextRestartDelayMs backs off up to 60s and resets after 30s uptime", () => {
    expect(nextRestartDelayMs(3_000, 100)).toEqual({ waitMs: 3_000, nextDelayMs: 6_000 });
    expect(nextRestartDelayMs(6_000, 100)).toEqual({ waitMs: 6_000, nextDelayMs: 12_000 });
    expect(nextRestartDelayMs(48_000, 100)).toEqual({ waitMs: 48_000, nextDelayMs: 60_000 });
    expect(nextRestartDelayMs(60_000, 35_000)).toEqual({ waitMs: 3_000, nextDelayMs: 6_000 });
  });
});

describe("probe-upstream helpers", () => {
  test("parseSseText normalizes CRLF frame separators and skips [DONE]", () => {
    const raw = 'data: {"n":1}\r\n\r\ndata: {"n":2}\r\n\r\ndata: [DONE]\r\n\r\n';
    expect(parseSseText(raw)).toEqual([{ n: 1 }, { n: 2 }]);
  });
});

describe("verify-proxies helpers", () => {
  test("parseConcurrency falls back cleanly on non-finite or non-positive values", () => {
    expect(parseConcurrency(undefined)).toBe(4);
    expect(parseConcurrency("")).toBe(4);
    expect(parseConcurrency("abc")).toBe(4);
    expect(parseConcurrency("0")).toBe(4);
    expect(parseConcurrency("-3")).toBe(4);
    expect(parseConcurrency("6.8")).toBe(6);
  });

  test("probeWithDeadline enforces hard timeout when probe hangs", async () => {
    const cfg = loadConfig({});
    const hung = await probeWithDeadline(null, cfg, 25, () => new Promise(() => {}));
    expect(hung.ok).toBe(false);
    expect(hung.error).toBe("probe hard timeout");

    const ok = await probeWithDeadline(null, cfg, 200, async () => ({
      ok: true,
      ip: "203.0.113.5",
      egressKey: "v4:203.0.113.5",
      country: "US",
      latencyMs: 10,
      upstreamOk: true,
      error: null,
    }));
    expect(ok.ok).toBe(true);
    expect(ok.ip).toBe("203.0.113.5");
  });
});
