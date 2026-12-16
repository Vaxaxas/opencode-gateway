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
  injectEnvBlock: boolean;
  injectCoreTools: boolean;
  aliasClaudeTools: boolean;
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
  if (v === undefined || v.trim() === "") return fallback;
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

export interface ConfigReloaderOptions {
  envFilePath?: string;
  baseEnv?: Record<string, string | undefined>;
}

/**
 * Per-App configuration loader and `.env` diff tracker. Keeps shell-pinned
 * environment variables intact across reloads without module-global state.
 */
export class ConfigReloader {
  private readonly startupEnvPath: string;
  private readonly baseEnv?: Record<string, string | undefined>;
  private readonly initialDiskEnv: Record<string, string>;
  private readonly shellPinnedKeys: Set<string>;
  private lastDiskEnv: Record<string, string>;
  private readonly managedDiskKeys: Set<string>;

  constructor(opts: ConfigReloaderOptions = {}) {
    this.baseEnv = opts.baseEnv;
    const base = opts.baseEnv ?? process.env;
    this.startupEnvPath = opts.envFilePath ?? (base.ENV_FILE !== undefined ? base.ENV_FILE : ".env");
    this.initialDiskEnv = this.startupEnvPath ? readEnvFile(this.startupEnvPath) : {};
    this.shellPinnedKeys = new Set<string>(
      Object.keys(base).filter(
        (k) => base[k] !== undefined && base[k] !== this.initialDiskEnv[k],
      ),
    );
    this.lastDiskEnv = { ...this.initialDiskEnv };
    this.managedDiskKeys = new Set<string>(
      Object.keys(this.initialDiskEnv).filter((k) => !this.shellPinnedKeys.has(k)),
    );
  }

  /** Load initial config, honoring `ENV_FILE` when present without clobbering shell-pinned keys. */
  loadStartup(baseEnv: Record<string, string | undefined> = this.baseEnv ?? process.env): Config {
    const merged: Record<string, string | undefined> = { ...baseEnv };
    for (const [k, v] of Object.entries(this.initialDiskEnv)) {
      if (this.shellPinnedKeys.has(k)) continue;
      if (merged[k] === undefined) merged[k] = v;
    }
    return loadConfig(merged);
  }

  /**
   * Reload configuration by re-reading `.env` (or `ENV_FILE`) from disk and
   * merging with `baseEnv` without clobbering shell-pinned variables.
   */
  reload(envFilePath?: string, baseEnv: Record<string, string | undefined> = this.baseEnv ?? process.env): Config {
    const path = envFilePath ?? (baseEnv.ENV_FILE !== undefined ? baseEnv.ENV_FILE : this.startupEnvPath);
    const diskEnv = path ? readEnvFile(path) : {};
    const merged: Record<string, string | undefined> = { ...baseEnv };

    if (path !== this.startupEnvPath) {
      for (const [k, v] of Object.entries(diskEnv)) {
        if (this.shellPinnedKeys.has(k)) continue;
        merged[k] = v;
      }
    } else {
      for (const k of this.managedDiskKeys) {
        if (!(k in diskEnv) && (merged[k] === this.lastDiskEnv[k] || merged[k] === this.initialDiskEnv[k])) {
          delete merged[k];
        }
      }
      for (const [k, v] of Object.entries(diskEnv)) {
        if (this.shellPinnedKeys.has(k)) continue;
        if (v !== this.lastDiskEnv[k] || baseEnv[k] === this.initialDiskEnv[k] || baseEnv[k] === undefined) {
          merged[k] = v;
        }
        this.managedDiskKeys.add(k);
      }
      this.lastDiskEnv = diskEnv;
    }

    return loadConfig(merged);
  }
}

/** Return a new `Config` with reloadable runtime fields applied without mutating `current`. */
export function mergeReloadableConfig(current: Config, next: Config): Config {
  return {
    ...current,
    proxies: next.proxies,
    proxyFile: next.proxyFile,
    egressMode: next.egressMode,
    allowDirect: next.allowDirect,
    routeRpm: next.routeRpm,
    maxConcurrentPerRoute: next.maxConcurrentPerRoute,
    maxSessionsPerRoute: next.maxSessionsPerRoute,
    isolationMode: next.isolationMode,
    minRequestGapMs: next.minRequestGapMs,
    sessionTtlMs: next.sessionTtlMs,
    sessionIdleEvictMs: next.sessionIdleEvictMs,
    acquireWaitMs: next.acquireWaitMs,
    quarantineMs: next.quarantineMs,
    probeIntervalMs: next.probeIntervalMs,
    probeTimeoutMs: next.probeTimeoutMs,
    probeConcurrency: next.probeConcurrency,
    probeFailureThreshold: next.probeFailureThreshold,
    maxAttempts: next.maxAttempts,
    quotaFailover: next.quotaFailover,
    lockCountry: next.lockCountry,
    defaultModel: next.defaultModel,
    modelMap: next.modelMap,
    modelFallback: next.modelFallback,
    freeModelsOnly: next.freeModelsOnly,
    opencodeWorkdir: next.opencodeWorkdir,
    opencodePlatform: next.opencodePlatform,
    injectEnvBlock: next.injectEnvBlock,
    injectCoreTools: next.injectCoreTools,
    aliasClaudeTools: next.aliasClaudeTools,
  };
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

export function loadConfig(env?: Record<string, string | undefined>): Config {
  let effectiveEnv: Record<string, string | undefined>;
  if (env !== undefined) {
    effectiveEnv = env;
  } else if (process.env.ENV_FILE) {
    const diskEnv = readEnvFile(process.env.ENV_FILE);
    effectiveEnv = { ...diskEnv, ...process.env };
  } else {
    effectiveEnv = process.env;
  }
  const inline = list(effectiveEnv, "PROXIES");
  const rawProxyFile = effectiveEnv.PROXY_FILE !== undefined ? effectiveEnv.PROXY_FILE.trim() : "./proxies.txt";
  const proxyFile = rawProxyFile || undefined;
  const file = loadProxyFile(proxyFile, !!proxyFile && effectiveEnv.PROXY_FILE !== undefined);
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
    const parsed = JSON.parse(str(effectiveEnv, "MODEL_MAP", "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      modelMap = Object.fromEntries(
        Object.entries(parsed).filter(([, v]) => typeof v === "string") as [string, string][],
      );
    }
  } catch {
    // A malformed map is not fatal; explicit aliases are an optimisation.
  }

  const version = str(effectiveEnv, "OPENCODE_VERSION", "2.4.3");
  const injectCoreTools = bool(effectiveEnv, "INJECT_CORE_TOOLS", true);
  const aliasClaudeTools = bool(effectiveEnv, "ALIAS_CLAUDE_TOOLS", injectCoreTools);
  const isolationMode = str(effectiveEnv, "ISOLATION_MODE", "balanced") === "strict" ? "strict" : "balanced";
  const rawEgressMode = str(effectiveEnv, "EGRESS_MODE", "auto");
  if (rawEgressMode !== "auto" && rawEgressMode !== "proxy_only" && rawEgressMode !== "direct") {
    throw new Error(`Invalid EGRESS_MODE '${rawEgressMode}'; expected 'auto', 'proxy_only', or 'direct'`);
  }
  const egressMode: EgressMode = rawEgressMode;
  return {
    host: str(effectiveEnv, "HOST", "127.0.0.1"),
    port: num(effectiveEnv, "PORT", 8787),
    dbPath: str(effectiveEnv, "DB_PATH", "./data/gateway.db"),
    apiKeys: list(effectiveEnv, "API_KEYS"),
    adminToken: str(effectiveEnv, "ADMIN_TOKEN"),
    allowNoAuth: bool(effectiveEnv, "ALLOW_NO_AUTH", true),
    maxBodyBytes: num(effectiveEnv, "MAX_BODY_BYTES", 20 * 1024 * 1024),
    corsOrigin: effectiveEnv.CORS_ORIGIN !== undefined ? effectiveEnv.CORS_ORIGIN.trim() : "*",
    logLevel: str(effectiveEnv, "LOG_LEVEL", "info") as LogLevel,

    upstreamBaseUrl: str(effectiveEnv, "UPSTREAM_BASE_URL", "https://opencode.ai/inference/openai/v1").replace(/\/+$/, ""),
    upstreamModelsUrl: str(effectiveEnv, "UPSTREAM_MODELS_URL", "https://opencode.ai/zen/v1/models"),
    upstreamApiKey: str(effectiveEnv, "UPSTREAM_API_KEY", "public"),
    opencodeVersion: version,
    opencodeWorkdir: str(effectiveEnv, "OPENCODE_WORKDIR", "."),
    opencodePlatform: str(effectiveEnv, "OPENCODE_PLATFORM", "unknown"),
    injectEnvBlock: bool(effectiveEnv, "INJECT_ENV_BLOCK", true),
    injectCoreTools,
    aliasClaudeTools,
    userAgent: `opencode/latest/${version}/cli`,

    defaultModel: str(effectiveEnv, "DEFAULT_MODEL", "deepseek-v4.1-flash-free"),
    modelMap,
    modelFallback: bool(effectiveEnv, "MODEL_FALLBACK", true),
    freeModelsOnly: bool(effectiveEnv, "FREE_MODELS_ONLY", true),

    proxies,
    proxyFile,
    egressMode,
    allowDirect: bool(effectiveEnv, "ALLOW_DIRECT", true),
    probeIntervalMs: num(effectiveEnv, "PROBE_INTERVAL_MS", 300_000),
    probeTimeoutMs: num(effectiveEnv, "PROBE_TIMEOUT_MS", 10_000),
    probeConcurrency: num(effectiveEnv, "PROBE_CONCURRENCY", 4),
    probeFailureThreshold: Math.max(1, num(effectiveEnv, "PROBE_FAILURE_THRESHOLD", 2)),
    quarantineMs: num(effectiveEnv, "QUARANTINE_MS", 60_000),
    maxAttempts: num(effectiveEnv, "MAX_ATTEMPTS", 3),
    // Local per-route rate limits default to 0 (disabled / unlimited) for
    // single-user deployments so the gateway never self-throttles tool loops.
    // Set any of these > 0 in .env if multi-user per-egress throttling is needed.
    maxConcurrentPerRoute: isolationMode === "strict" ? 1 : num(effectiveEnv, "MAX_CONCURRENT_PER_ROUTE", 0),
    maxSessionsPerRoute: isolationMode === "strict" ? 1 : num(effectiveEnv, "MAX_SESSIONS_PER_ROUTE", 0),
    isolationMode,
    sessionTtlMs: num(effectiveEnv, "SESSION_TTL_MS", 12 * 60 * 60 * 1000),
    routeRpm: num(effectiveEnv, "ROUTE_RPM", 0),
    minRequestGapMs: num(effectiveEnv, "MIN_REQUEST_GAP_MS", 0),
    quotaFailover: bool(effectiveEnv, "QUOTA_FAILOVER", true),
    lockCountry: bool(effectiveEnv, "LOCK_COUNTRY", true),
    acquireWaitMs: Math.max(0, num(effectiveEnv, "ACQUIRE_WAIT_MS", 2500)),
    sessionIdleEvictMs: num(effectiveEnv, "SESSION_IDLE_EVICT_MS", 120_000),

    headerTimeoutMs: num(effectiveEnv, "HEADER_TIMEOUT_MS", 120_000),
    chunkTimeoutMs: num(effectiveEnv, "CHUNK_TIMEOUT_MS", 120_000),
    totalTimeoutMs: num(effectiveEnv, "TOTAL_TIMEOUT_MS", 900_000),

    responseTtlMs: num(effectiveEnv, "RESPONSE_TTL_MS", 7 * 24 * 60 * 60 * 1000),
  };
}

let defaultReloader: ConfigReloader | undefined;

/**
 * Reload configuration by re-reading `.env` (or `ENV_FILE`) from disk and
 * merging with `process.env` without clobbering shell-pinned variables.
 */
export function reloadConfig(envFilePath?: string): Config {
  defaultReloader ??= new ConfigReloader();
  return defaultReloader.reload(envFilePath);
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
