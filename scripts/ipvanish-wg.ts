#!/usr/bin/env bun
/**
 * IPVanish WireGuard provisioner + multi-tunnel wireproxy runner.
 *
 * Uses IPVanish v3 API (username/password via IPVANISH_USER / IPVANISH_PASS or
 * --user / --pass) to register independent WireGuard configs across diverse,
 * low-load nodes, generates per-node wireproxy configs + gateway proxies.txt,
 * and optionally starts/supervises the userspace wireproxy processes.
 *
 * Examples:
 *   IPVANISH_USER=... IPVANISH_PASS=... bun scripts/ipvanish-wg.ts provision \
 *     --count 6 --countries SK,CZ,AT,NO,CH,FR --out-dir wg-nodes --proxies proxies.txt
 *
 *   bun scripts/ipvanish-wg.ts serve --dir wg-nodes --bin bin/wireproxy
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const IPVANISH_API_KEY = "185f600f32cee535b0bef41ad77c1acd";
const IPVANISH_BASE = "https://api.ipvanish.com/api/v3";

interface ServerEntry {
  name: string;
  city: string;
  country: string;
  ip_address: string;
  capacity: number;
  maintenance: boolean;
  pop: string;
}

function flag(name: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx === -1) return fallback;
  return process.argv[idx + 1] ?? fallback;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function generateWgKeypair(): { privateKey: string; publicKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const priv = (privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
  const pub = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
  return { privateKey: priv, publicKey: pub };
}

function pickServers(
  servers: ServerEntry[],
  opts: {
    count: number;
    countries?: string[];
    excludeHosts: Set<string>;
    excludeSubnets: Set<string>;
    maxCapacity: number;
  },
): ServerEntry[] {
  const countrySet = opts.countries?.length ? new Set(opts.countries.map((c) => c.toUpperCase())) : null;
  const eligible = servers
    .filter((s) => {
      if (s.maintenance || !s.name || !s.ip_address) return false;
      if (opts.excludeHosts.has(s.name)) return false;
      const subnet24 = s.ip_address.split(".").slice(0, 3).join(".");
      if (opts.excludeSubnets.has(subnet24)) return false;
      if (countrySet && !countrySet.has(s.country.toUpperCase())) return false;
      if (s.capacity > opts.maxCapacity) return false;
      return true;
    })
    .sort((a, b) => a.capacity - b.capacity);

  const picked: ServerEntry[] = [];
  const usedSubnets = new Set<string>(opts.excludeSubnets);
  const usedCities = new Set<string>();
  const usedCountries = new Set<string>();

  // Pass 1: one low-load server per country & unique /24 subnet.
  for (const s of eligible) {
    if (picked.length >= opts.count) break;
    const subnet24 = s.ip_address.split(".").slice(0, 3).join(".");
    if (usedCountries.has(s.country) || usedSubnets.has(subnet24)) continue;
    picked.push(s);
    usedCountries.add(s.country);
    usedCities.add(`${s.country}:${s.city}`);
    usedSubnets.add(subnet24);
  }

  // Pass 2: unique city & unique /24 subnet.
  for (const s of eligible) {
    if (picked.length >= opts.count) break;
    const subnet24 = s.ip_address.split(".").slice(0, 3).join(".");
    const cityKey = `${s.country}:${s.city}`;
    if (usedCities.has(cityKey) || usedSubnets.has(subnet24)) continue;
    picked.push(s);
    usedCities.add(cityKey);
    usedSubnets.add(subnet24);
  }

  // Pass 3: unique /24 subnet.
  for (const s of eligible) {
    if (picked.length >= opts.count) break;
    const subnet24 = s.ip_address.split(".").slice(0, 3).join(".");
    if (usedSubnets.has(subnet24)) continue;
    picked.push(s);
    usedSubnets.add(subnet24);
  }

  return picked;
}

async function provision(): Promise<void> {
  const username = flag("user", process.env.IPVANISH_USER);
  const password = flag("pass", process.env.IPVANISH_PASS);
  if (!username || !password) {
    console.error("[ipvanish-wg] Set IPVANISH_USER and IPVANISH_PASS or pass --user and --pass");
    process.exit(1);
  }

  const count = Number(flag("count", "6"));
  const basePort = Number(flag("base-port", "25501"));
  const maxCapacity = Number(flag("max-capacity", "18"));
  const delayMs = Number(flag("delay-ms", "2000"));
  const outDir = resolve(flag("out-dir", "wg-nodes")!);
  const proxiesFile = resolve(flag("proxies", "proxies.txt")!);
  const countries = flag("countries")
    ?.split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const excludeHosts = new Set(
    (flag("exclude") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const excludeSubnets = new Set(
    (flag("exclude-subnets") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const append = hasFlag("append");

  const loginRes = await fetch(`${IPVANISH_BASE}/login`, {
    method: "POST",
    headers: { "X-API-Version": "3.3", "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: IPVANISH_API_KEY, username, password }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!loginRes.ok) {
    console.error(`[ipvanish-wg] login failed: HTTP ${loginRes.status} ${(await loginRes.text()).slice(0, 200)}`);
    process.exit(1);
  }
  const login = (await loginRes.json()) as { access_token?: string };
  if (!login.access_token) {
    console.error("[ipvanish-wg] login response did not contain access_token");
    process.exit(1);
  }

  const srvRes = await fetch(`${IPVANISH_BASE}/servers?simple_type=true`, {
    headers: { "X-API-VERSION": "3.3", Authorization: `Bearer ${login.access_token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!srvRes.ok) {
    console.error(`[ipvanish-wg] server list failed: HTTP ${srvRes.status}`);
    process.exit(1);
  }
  const srvJson = (await srvRes.json()) as { servers?: ServerEntry[] };
  const servers = srvJson.servers ?? [];
  const chosen = pickServers(servers, { count, countries, excludeHosts, excludeSubnets, maxCapacity });
  if (chosen.length === 0) {
    console.error("[ipvanish-wg] no eligible servers matched filters");
    process.exit(1);
  }

  mkdirSync(outDir, { recursive: true });
  const proxyLines: string[] = [];
  if (append && existsSync(proxiesFile)) {
    const existing = readFileSync(proxiesFile, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    proxyLines.push(...existing);
  }

  for (const [i, srv] of chosen.entries()) {
    const port = basePort + i;
    const shortName = srv.name.replace(/\.ipvanish\.com$/i, "");
    const label = `wg-${shortName}`;
    const keys = generateWgKeypair();

    const wgRes = await fetch(`${IPVANISH_BASE}/wireguard`, {
      method: "POST",
      headers: {
        "X-API-VERSION": "3.3",
        "Content-Type": "application/json",
        Authorization: `Bearer ${login.access_token}`,
      },
      body: JSON.stringify({ publickey: keys.publicKey, server: srv.name, UUID: randomUUID() }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await wgRes.text();
    if (!wgRes.ok) {
      console.error(`[ipvanish-wg] ${srv.name} failed (${wgRes.status}): ${text.slice(0, 200)}`);
      if (text.includes("1015")) break;
      continue;
    }

    const parsed = JSON.parse(text) as {
      config?: {
        Interface?: { Address?: string; DNS?: string | string[] };
        Peer?: { PublicKey?: string; Endpoint?: string };
      };
    };
    const iface = parsed.config?.Interface;
    const peer = parsed.config?.Peer;
    if (!iface?.Address || !peer?.PublicKey || !peer?.Endpoint) {
      console.error(`[ipvanish-wg] ${srv.name} returned incomplete WireGuard payload`);
      continue;
    }
    const dns = Array.isArray(iface.DNS) ? iface.DNS.join(", ") : (iface.DNS ?? "1.1.1.1, 1.0.0.1");
    const wgConfPath = join(outDir, `${shortName}.wg.conf`);
    const wpConfPath = join(outDir, `${shortName}.wireproxy.conf`);

    writeFileSync(
      wgConfPath,
      [
        "[Interface]",
        `PrivateKey = ${keys.privateKey}`,
        `Address = ${iface.Address}`,
        `DNS = ${dns}`,
        "",
        "[Peer]",
        `PublicKey = ${peer.PublicKey}`,
        "AllowedIPs = 0.0.0.0/0",
        `Endpoint = ${peer.Endpoint}`,
        "PersistentKeepalive = 25",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    writeFileSync(
      wpConfPath,
      [
        `WGConfig = ${wgConfPath}`,
        "",
        "[http]",
        `BindAddress = 127.0.0.1:${port}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    proxyLines.push(`${label}|http://127.0.0.1:${port}|${srv.country.toUpperCase()}|1`);
    console.log(
      `[ipvanish-wg] ${label} -> 127.0.0.1:${port} (${srv.country}/${srv.city}, cap=${srv.capacity}, endpoint=${peer.Endpoint})`,
    );

    if (i < chosen.length - 1 && delayMs > 0) {
      await Bun.sleep(delayMs);
    }
  }

  writeFileSync(proxiesFile, `# Managed by scripts/ipvanish-wg.ts\n${proxyLines.join("\n")}\n`);
  console.log(`[ipvanish-wg] wrote ${proxyLines.length} routes to ${proxiesFile}`);
}

async function serve(): Promise<void> {
  const dir = resolve(flag("dir", "wg-nodes")!);
  const bin = resolve(flag("bin", process.platform === "win32" ? "wireproxy.exe" : "bin/wireproxy")!);
  if (!existsSync(dir)) {
    console.error(`[ipvanish-wg] directory not found: ${dir}`);
    process.exit(1);
  }
  const configs = readdirSync(dir)
    .filter((f) => f.endsWith(".wireproxy.conf"))
    .sort()
    .map((f) => join(dir, f));
  if (configs.length === 0) {
    console.error(`[ipvanish-wg] no *.wireproxy.conf files found in ${dir}`);
    process.exit(1);
  }

  let stopping = false;
  const procs = new Set<Bun.Subprocess>();
  const startOne = (conf: string) => {
    if (stopping) return;
    const proc = Bun.spawn([bin, "-c", conf], {
      stdout: "ignore",
      stderr: "pipe",
    });
    procs.add(proc);
    void proc.exited.then((code) => {
      procs.delete(proc);
      if (!stopping) {
        console.error(`[ipvanish-wg] wireproxy ${conf} exited (${code}); restarting in 3s`);
        setTimeout(() => startOne(conf), 3000);
      }
    });
  };

  for (const conf of configs) startOne(conf);
  console.log(`[ipvanish-wg] supervising ${configs.length} wireproxy tunnels from ${dir}`);

  const shutdown = (sig: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[ipvanish-wg] stopping ${procs.size} wireproxy tunnels (${sig})`);
    for (const proc of procs) proc.kill();
    setTimeout(() => process.exit(0), 200);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  await new Promise(() => {});
}

const cmd = process.argv[2] ?? "provision";
if (cmd === "serve") await serve();
else await provision();
