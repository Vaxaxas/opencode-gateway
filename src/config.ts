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
  dailyRequestCap: number;
  quotaFailover: boolean;
  lockCountry: boolean;
  acquireWaitMs: number;
  sessionIdleEvictMs: number;

  headerTimeoutMs: number;
  chunkTimeoutMs: number;
  totalTimeoutMs: number;

  responseTtlMs: number;
}

function str(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}

function list(name: string): string[] {
  return str(name)
    .split(/[,\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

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

export function loadConfig(): Config {
  const inline = list("PROXIES");
  const proxyFile = str("PROXY_FILE", "./proxies.txt");
  const file = loadProxyFile(proxyFile, !!process.env.PROXY_FILE);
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
    const parsed = JSON.parse(str("MODEL_MAP", "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      modelMap = Object.fromEntries(
        Object.entries(parsed).filter(([, v]) => typeof v === "string") as [string, string][],
      );
    }
  } catch {
    // A malformed map is not fatal; explicit aliases are an optimisation.
  }

  const version = str("OPENCODE_VERSION", "2.4.3");
  const isolationMode = str("ISOLATION_MODE", "balanced") === "strict" ? "strict" : "balanced";
  return {
    host: str("HOST", "127.0.0.1"),
    port: num("PORT", 8787),
    dbPath: str("DB_PATH", "./data/gateway.db"),
    apiKeys: list("API_KEYS"),
    adminToken: str("ADMIN_TOKEN"),
    allowNoAuth: bool("ALLOW_NO_AUTH", true),
    maxBodyBytes: num("MAX_BODY_BYTES", 20 * 1024 * 1024),
    corsOrigin: str("CORS_ORIGIN", "*"),
    logLevel: str("LOG_LEVEL", "info") as LogLevel,

    upstreamBaseUrl: str("UPSTREAM_BASE_URL", "https://opencode.ai/inference/openai/v1").replace(/\/+$/, ""),
    upstreamModelsUrl: str("UPSTREAM_MODELS_URL", "https://opencode.ai/zen/v1/models"),
    upstreamApiKey: str("UPSTREAM_API_KEY", "public"),
    opencodeVersion: version,
    opencodeWorkdir: str("OPENCODE_WORKDIR", process.platform === "win32" ? "C:\\workspace" : "/workspace"),
    opencodePlatform: str("OPENCODE_PLATFORM", process.platform),
    opencodeGitRepo: bool("OPENCODE_GIT_REPO", false),
    injectEnvBlock: bool("INJECT_ENV_BLOCK", true),
    injectCoreTools: bool("INJECT_CORE_TOOLS", true),
    userAgent: `opencode/latest/${version}/cli`,

    defaultModel: str("DEFAULT_MODEL", "deepseek-v4.1-flash-free"),
    modelMap,
    modelFallback: bool("MODEL_FALLBACK", true),
    freeModelsOnly: bool("FREE_MODELS_ONLY", true),

    proxies,
    proxyFile: proxyFile || undefined,
    egressMode: (str("EGRESS_MODE", "auto") as EgressMode) ?? "auto",
    allowDirect: bool("ALLOW_DIRECT", true),
    probeIntervalMs: num("PROBE_INTERVAL_MS", 300_000),
    probeTimeoutMs: num("PROBE_TIMEOUT_MS", 10_000),
    probeConcurrency: num("PROBE_CONCURRENCY", 4),
    probeFailureThreshold: Math.max(1, num("PROBE_FAILURE_THRESHOLD", 2)),
    quarantineMs: num("QUARANTINE_MS", 60_000),
    maxAttempts: num("MAX_ATTEMPTS", 3),
    maxConcurrentPerRoute: isolationMode === "strict" ? 1 : num("MAX_CONCURRENT_PER_ROUTE", 2),
    maxSessionsPerRoute: isolationMode === "strict" ? 1 : num("MAX_SESSIONS_PER_ROUTE", 8),
    isolationMode,
    sessionTtlMs: num("SESSION_TTL_MS", 12 * 60 * 60 * 1000),
    routeRpm: num("ROUTE_RPM", 10),
    minRequestGapMs: num("MIN_REQUEST_GAP_MS", 150),
    dailyRequestCap: num("DAILY_REQUEST_CAP", 150),
    quotaFailover: bool("QUOTA_FAILOVER", true),
    lockCountry: bool("LOCK_COUNTRY", true),
    acquireWaitMs: Math.max(0, num("ACQUIRE_WAIT_MS", 2500)),
    sessionIdleEvictMs: num("SESSION_IDLE_EVICT_MS", 120_000),

    headerTimeoutMs: num("HEADER_TIMEOUT_MS", 120_000),
    chunkTimeoutMs: num("CHUNK_TIMEOUT_MS", 120_000),
    totalTimeoutMs: num("TOTAL_TIMEOUT_MS", 900_000),

    responseTtlMs: num("RESPONSE_TTL_MS", 7 * 24 * 60 * 60 * 1000),
  };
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
