import { describe, expect, test } from "bun:test";
import { createServer, connect, type Socket } from "node:net";
import {
  handleConnection,
  parseConnectHead,
  parseSocksUpstreams,
  type Upstream,
} from "../scripts/socks5-bridge.ts";
import {
  nextRestartDelayMs,
  parseAppendLines,
  parseIntFlag,
  pickServers,
  type ServerEntry,
} from "../scripts/ipvanish-wg.ts";
import { parseConcurrency, probeWithDeadline } from "../scripts/verify-proxies.ts";
import { loadConfig } from "../src/config.ts";

async function makeSocketPair(): Promise<{
  clientSide: Socket;
  serverSide: Socket;
  close: () => Promise<void>;
}> {
  let serverSide!: Socket;
  const server = createServer();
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
  return {
    clientSide,
    serverSide,
    close: async () => {
      clientSide.destroy();
      serverSide.destroy();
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
    const clientPair = await makeSocketPair();
    const remotePair = await makeSocketPair();
    const upstream: Upstream = { label: "u", host: "127.0.0.1", port: 1080, localPort: 19001 };

    let resolveSocks!: (res: { socket: Socket }) => void;
    const socksPromise = new Promise<{ socket: Socket }>((r) => {
      resolveSocks = r;
    });

    const handled = handleConnection(
      clientPair.serverSide,
      upstream,
      30_000,
      (() => socksPromise) as any,
    );

    clientPair.clientSide.write("CONNECT example.com:443 HTTP/1.1\r\n\r\n");
    await Bun.sleep(20);

    // Simulate client socket error/reset while SOCKS5 handshake is still pending.
    clientPair.serverSide.destroy(new Error("ECONNRESET"));
    await Bun.sleep(20);

    resolveSocks({ socket: remotePair.serverSide });
    await handled;

    expect(remotePair.serverSide.destroyed).toBe(true);
    await clientPair.close();
    await remotePair.close();
  });

  test("handleConnection closes remote when peer disconnects while paused during handshake", async () => {
    const clientPair = await makeSocketPair();
    const remotePair = await makeSocketPair();
    const upstream: Upstream = { label: "u", host: "127.0.0.1", port: 1080, localPort: 19001 };

    let resolveSocks!: (res: { socket: Socket }) => void;
    const socksPromise = new Promise<{ socket: Socket }>((r) => {
      resolveSocks = r;
    });

    const handled = handleConnection(
      clientPair.serverSide,
      upstream,
      30_000,
      (() => socksPromise) as any,
    );

    clientPair.clientSide.write("CONNECT example.com:443 HTTP/1.1\r\n\r\n");
    await Bun.sleep(20);

    clientPair.clientSide.destroy();
    resolveSocks({ socket: remotePair.serverSide });
    await handled;
    await Bun.sleep(30);

    expect(remotePair.serverSide.destroyed).toBe(true);
    await clientPair.close();
    await remotePair.close();
  });

  test("handleConnection forwards pipelined leftover bytes and 200 Connection Established", async () => {
    const clientPair = await makeSocketPair();
    const remotePair = await makeSocketPair();
    const upstream: Upstream = { label: "u", host: "127.0.0.1", port: 1080, localPort: 19001 };

    const receivedRemote: Buffer[] = [];
    remotePair.clientSide.on("data", (d) => receivedRemote.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));

    const receivedClient: Buffer[] = [];
    clientPair.clientSide.on("data", (d) => receivedClient.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));

    const handled = handleConnection(
      clientPair.serverSide,
      upstream,
      30_000,
      (async () => ({ socket: remotePair.serverSide })) as any,
    );

    clientPair.clientSide.write("CONNECT example.com:443 HTTP/1.1\r\n\r\nHELLO");
    await handled;
    await Bun.sleep(20);

    expect(Buffer.concat(receivedClient).toString("utf8")).toContain("200 Connection Established");
    expect(Buffer.concat(receivedRemote).toString("utf8")).toBe("HELLO");

    await clientPair.close();
    await remotePair.close();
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

  test("parseAppendLines extracts max port and existing wg host exclusions", () => {
    const parsed = parseAppendLines(
      "# Managed\nwg-cz-prg-a01|http://127.0.0.1:25501|CZ|1\nwg-de-fra-a01|http://127.0.0.1:25504|DE|1\n",
    );
    expect(parsed.existing.length).toBe(2);
    expect(parsed.maxPort).toBe(25504);
    expect(parsed.existingHosts).toEqual([
      "cz-prg-a01",
      "cz-prg-a01.ipvanish.com",
      "de-fra-a01",
      "de-fra-a01.ipvanish.com",
    ]);
  });

  test("nextRestartDelayMs backs off up to 60s and resets after 30s uptime", () => {
    expect(nextRestartDelayMs(3_000, 100)).toEqual({ waitMs: 3_000, nextDelayMs: 6_000 });
    expect(nextRestartDelayMs(6_000, 100)).toEqual({ waitMs: 6_000, nextDelayMs: 12_000 });
    expect(nextRestartDelayMs(48_000, 100)).toEqual({ waitMs: 48_000, nextDelayMs: 60_000 });
    expect(nextRestartDelayMs(60_000, 35_000)).toEqual({ waitMs: 3_000, nextDelayMs: 6_000 });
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
