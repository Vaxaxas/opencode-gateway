import { readFileSync } from "node:fs";

export type EgressMode = "auto" | "proxy_only" | "direct";
export type LogLevel = "debug" | "info" | "warn" | "error" | "none";

export interface ProxyConfig {
  id: string;
  url: string;
  label: string;
  country?: string;
  tier?: number;
}

export interface Config {
  host: string;
  port: number;
  dbPath: string;
  apiKeys: string[];
  adminToken: string;
  allowNoAuth: boolean;
  maxBodyBytes: number;
  corsOrigin: string;
  logLevel: LogLevel;

  upstreamBaseUrl: string;
  upstreamModelsUrl: string;
  upstreamApiKey: string;
  opencodeVersion: string;
  opencodeWorkdir: string;
  opencodePlatform: string;
  opencodeGitRepo: boolean;
  injectEnvBlock: boolean;
  injectCoreTools: boolean;
  userAgent: string;

  defaultModel: string;
  modelMap: Record<string, string>;
  modelFallback: boolean;
  freeModelsOnly: boolean;

  proxies: ProxyConfig[];
  proxyFile?: string;
  egressMode: EgressMode;
  allowDirect: boolean;
  probeIntervalMs: number;
  probeTimeoutMs: number;
  probeConcurrency: number;
  probeFailureThreshold: number;
  quarantineMs: number;
  maxAttempts: number;
  maxConcurrentPerRoute: number;
  maxSessionsPerRoute: number;
  isolationMode: "balanced" | "strict";
  sessionTtlMs: number;
  routeRpm: number;
  minRequestGapMs: number;
  quotaFailover: boolean;
  lockCountry: boolean;
  acquireWaitMs: number;
  sessionIdleEvictMs: number;

  headerTimeoutMs: number;
  chunkTimeoutMs: number;
  totalTimeoutMs: number;

  responseTtlMs: number;
}

function str(env: Record<string, string | undefined>, name: string, fallback = ""): string {
  const v = env[name];
  return v === undefined || v === "" ? fallback : v;
}

function num(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const v = env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(env: Record<string, string | undefined>, name: string, fallback: boolean): boolean {
  const v = env[name];
  if (v === undefined || v === "") return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}

function list(env: Record<string, string | undefined>, name: string): string[] {
  return str(env, name)
    .split(/[,\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const ENV_UNESCAPE: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

function parseEnvValue(raw: string): string {
  const val = raw.trim();
  if (val.startsWith('"')) {
    for (let i = 1; i < val.length; i++) {
      if (val[i] === "\\") {
        i++;
        continue;
      }
      if (val[i] === '"') {
        const rest = val.slice(i + 1).trim();
        if (rest === "" || rest.startsWith("#")) {
          return val.slice(1, i).replace(/\\([nrt"\\])/g, (_, ch: string) => ENV_UNESCAPE[ch] ?? ch);
        }
        break;
      }
    }
  } else if (val.startsWith("'")) {
    const end = val.indexOf("'", 1);
    if (end !== -1) {
      const rest = val.slice(end + 1).trim();
      if (rest === "" || rest.startsWith("#")) {
        return val.slice(1, end);
      }
    }
  }
  const commentIdx = val.search(/\s+#/);
  return commentIdx !== -1 ? val.slice(0, commentIdx).trimEnd() : val;
}

/** Parse a `.env` file into key/value pairs without mutating `process.env`. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trimStart();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    out[key] = parseEnvValue(line.slice(eq + 1));
  }
  return out;
}

/** Read and parse a `.env` file on disk, returning `{}` if absent or unreadable. */
export function readEnvFile(path: string): Record<string, string> {
  try {
    return parseEnvFile(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

const startupEnvPath = process.env.ENV_FILE ?? ".env";
const initialDiskEnv = startupEnvPath ? readEnvFile(startupEnvPath) : {};
const shellPinnedKeys = new Set<string>(
  Object.keys(process.env).filter(
    (k) => process.env[k] !== undefined && process.env[k] !== initialDiskEnv[k],
  ),
);
let lastDiskEnv: Record<string, string> = { ...initialDiskEnv };
const managedDiskKeys = new Set<string>(
  Object.keys(initialDiskEnv).filter((k) => !shellPinnedKeys.has(k)),
);

function parseProxyLine(line: string, index: number): ProxyConfig | null {
  const raw = line.trim();
  if (!raw || raw.startsWith("#")) return null;
  const parts = raw.split("|").map((s) => s.trim());
  let label = `proxy-${index}`;
  let url = "";
  let country: string | undefined;
  let tier: number | undefined;

  if (parts.length === 1) {
    url = parts[0]!;
  } else if (parts.length === 2) {
    if (/^https?:\/\//i.test(parts[0]!)) {
      url = parts[0]!;
      country = parts[1]?.toUpperCase() || undefined;
      label = `proxy-${index}`;
    } else {
      label = parts[0]!;
      url = parts[1]!;
    }
  } else {
    label = parts[0]!;
    url = parts[1]!;
    country = parts[2]?.toUpperCase() || undefined;
    if (parts.length >= 4 && parts[3]) {
      const parsedTier = Number(parts[3]);
      if (Number.isFinite(parsedTier) && parsedTier >= 1) {
        tier = Math.floor(parsedTier);
      }
    }
  }

  if (!/^https?:\/\//i.test(url)) return null;
  return { id: label, label, url, country, ...(tier !== undefined ? { tier } : {}) };
}

function loadProxyFile(path: string | undefined, warnOnError = false): ProxyConfig[] {
  if (!path) return [];
  try {
    const text = readFileSync(path, "utf8");
    return text
      .split(/\r?\n/)
      .map((line, i) => parseProxyLine(line, i))
      .filter((p): p is ProxyConfig => p !== null);
  } catch (err) {
    if (warnOnError) {
      console.warn(
        `[config] PROXY_FILE '${path}' could not be read; continuing without file proxies: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return [];
  }
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const inline = list(env, "PROXIES");
  const rawProxyFile = env.PROXY_FILE !== undefined ? env.PROXY_FILE.trim() : "./proxies.txt";
  const proxyFile = rawProxyFile || undefined;
  const file = loadProxyFile(proxyFile, !!proxyFile && env.PROXY_FILE !== undefined);
  const inlineParsed = inline
    .map((line, i) => parseProxyLine(line, i))
    .filter((p): p is ProxyConfig => p !== null);
  const seen = new Set<string>();
  const ids = new Set<string>();
  const proxies: ProxyConfig[] = [];
  for (const p of [...inlineParsed, ...file]) {
    const key = p.url;
    if (seen.has(key)) continue;
    seen.add(key);
    // Duplicate labels would create duplicate route IDs, making affinity and
    // route_state ambiguous. Keep the label for display but make the ID unique.
    let id = p.id;
    if (ids.has(id)) {
      let n = 2;
      while (ids.has(`${p.id}-${n}`)) n++;
      id = `${p.id}-${n}`;
    }
    ids.add(id);
    proxies.push({ ...p, id });
  }

  let modelMap: Record<string, string> = {};
  try {
    const parsed = JSON.parse(str(env, "MODEL_MAP", "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      modelMap = Object.fromEntries(
        Object.entries(parsed).filter(([, v]) => typeof v === "string") as [string, string][],
      );
    }
  } catch {
    // A malformed map is not fatal; explicit aliases are an optimisation.
  }

  const version = str(env, "OPENCODE_VERSION", "2.4.3");
  const isolationMode = str(env, "ISOLATION_MODE", "balanced") === "strict" ? "strict" : "balanced";
  const rawEgressMode = str(env, "EGRESS_MODE", "auto");
  if (rawEgressMode !== "auto" && rawEgressMode !== "proxy_only" && rawEgressMode !== "direct") {
    throw new Error(`Invalid EGRESS_MODE '${rawEgressMode}'; expected 'auto', 'proxy_only', or 'direct'`);
  }
  const egressMode: EgressMode = rawEgressMode;
  return {
    host: str(env, "HOST", "127.0.0.1"),
    port: num(env, "PORT", 8787),
    dbPath: str(env, "DB_PATH", "./data/gateway.db"),
    apiKeys: list(env, "API_KEYS"),
    adminToken: str(env, "ADMIN_TOKEN"),
    allowNoAuth: bool(env, "ALLOW_NO_AUTH", true),
    maxBodyBytes: num(env, "MAX_BODY_BYTES", 20 * 1024 * 1024),
    corsOrigin: env.CORS_ORIGIN !== undefined ? env.CORS_ORIGIN.trim() : "*",
    logLevel: str(env, "LOG_LEVEL", "info") as LogLevel,

    upstreamBaseUrl: str(env, "UPSTREAM_BASE_URL", "https://opencode.ai/inference/openai/v1").replace(/\/+$/, ""),
    upstreamModelsUrl: str(env, "UPSTREAM_MODELS_URL", "https://opencode.ai/zen/v1/models"),
    upstreamApiKey: str(env, "UPSTREAM_API_KEY", "public"),
    opencodeVersion: version,
    opencodeWorkdir: str(env, "OPENCODE_WORKDIR", process.platform === "win32" ? "C:\\workspace" : "/workspace"),
    opencodePlatform: str(env, "OPENCODE_PLATFORM", process.platform),
    opencodeGitRepo: bool(env, "OPENCODE_GIT_REPO", false),
    injectEnvBlock: bool(env, "INJECT_ENV_BLOCK", true),
    injectCoreTools: bool(env, "INJECT_CORE_TOOLS", true),
    userAgent: `opencode/latest/${version}/cli`,

    defaultModel: str(env, "DEFAULT_MODEL", "deepseek-v4.1-flash-free"),
    modelMap,
    modelFallback: bool(env, "MODEL_FALLBACK", true),
    freeModelsOnly: bool(env, "FREE_MODELS_ONLY", true),

    proxies,
    proxyFile,
    egressMode,
    allowDirect: bool(env, "ALLOW_DIRECT", true),
    probeIntervalMs: num(env, "PROBE_INTERVAL_MS", 300_000),
    probeTimeoutMs: num(env, "PROBE_TIMEOUT_MS", 10_000),
    probeConcurrency: num(env, "PROBE_CONCURRENCY", 4),
    probeFailureThreshold: Math.max(1, num(env, "PROBE_FAILURE_THRESHOLD", 2)),
    quarantineMs: num(env, "QUARANTINE_MS", 60_000),
    maxAttempts: num(env, "MAX_ATTEMPTS", 3),
    maxConcurrentPerRoute: isolationMode === "strict" ? 1 : num(env, "MAX_CONCURRENT_PER_ROUTE", 2),
    maxSessionsPerRoute: isolationMode === "strict" ? 1 : num(env, "MAX_SESSIONS_PER_ROUTE", 8),
    isolationMode,
    sessionTtlMs: num(env, "SESSION_TTL_MS", 12 * 60 * 60 * 1000),
    routeRpm: num(env, "ROUTE_RPM", 10),
    minRequestGapMs: num(env, "MIN_REQUEST_GAP_MS", 150),
    quotaFailover: bool(env, "QUOTA_FAILOVER", true),
    lockCountry: bool(env, "LOCK_COUNTRY", true),
    acquireWaitMs: Math.max(0, num(env, "ACQUIRE_WAIT_MS", 2500)),
    sessionIdleEvictMs: num(env, "SESSION_IDLE_EVICT_MS", 120_000),

    headerTimeoutMs: num(env, "HEADER_TIMEOUT_MS", 120_000),
    chunkTimeoutMs: num(env, "CHUNK_TIMEOUT_MS", 120_000),
    totalTimeoutMs: num(env, "TOTAL_TIMEOUT_MS", 900_000),

    responseTtlMs: num(env, "RESPONSE_TTL_MS", 7 * 24 * 60 * 60 * 1000),
  };
}

/**
 * Reload configuration by re-reading `.env` (or `ENV_FILE`) from disk and
 * merging with `process.env` without clobbering shell-pinned variables.
 */
export function reloadConfig(envFilePath?: string): Config {
  const path = envFilePath ?? (process.env.ENV_FILE !== undefined ? process.env.ENV_FILE : ".env");
  const diskEnv = path ? readEnvFile(path) : {};
  const merged: Record<string, string | undefined> = { ...process.env };

  if (path !== startupEnvPath) {
    for (const [k, v] of Object.entries(diskEnv)) {
      if (shellPinnedKeys.has(k)) continue;
      merged[k] = v;
    }
  } else {
    for (const k of managedDiskKeys) {
      if (!(k in diskEnv) && (merged[k] === lastDiskEnv[k] || merged[k] === initialDiskEnv[k])) {
        delete merged[k];
      }
    }
    for (const [k, v] of Object.entries(diskEnv)) {
      if (shellPinnedKeys.has(k)) continue;
      if (v !== lastDiskEnv[k] || process.env[k] === initialDiskEnv[k] || process.env[k] === undefined) {
        merged[k] = v;
      }
      managedDiskKeys.add(k);
    }
    lastDiskEnv = diskEnv;
  }

  return loadConfig(merged);
}

export function maskedProxy(url: string): string {
  try {
    const u = new URL(url);
    if (u.username) u.username = "***";
    if (u.password) u.password = "***";
    return u.toString();
  } catch {
    return url.replace(/\/\/[^/@]+@/, "//***@");
  }
}

export const DIRECT_ROUTE_ID = "direct";
