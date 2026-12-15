import type { Config } from "./config.ts";
import type { Logger } from "./util/log.ts";
import { GatewayError } from "./util/errors.ts";
import { raceWithAbort } from "./util/http.ts";

export interface ModelInfo {
  id: string;
  name: string;
  context: number;
  output: number;
  tools: boolean;
  vision: boolean;
  reasoning: boolean;
  reasoningEfforts?: string[];
  raw: Record<string, unknown>;
}

const EFFORT_RANK = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Align a requested reasoning effort level with the target model's declared
 * `capabilities.reasoning.effort` list. Preserves native values such as `max`
 * or `xhigh` when supported, avoids emitting undeclared levels (e.g. `medium`
 * on models that only accept `low | high | max`), and falls back to OpenAI's
 * standard `low | medium | high` set when the model omits an explicit list.
 */
export function resolveModelReasoningEffort(
  requested: string | null | undefined,
  supported?: readonly string[],
): string | null {
  if (!requested) return null;
  const norm = requested.trim().toLowerCase();
  if (!norm) return null;

  if (!supported || supported.length === 0) {
    if (norm === "none") return null;
    if (norm === "minimal") return "low";
    if (norm === "xhigh" || norm === "max") return "high";
    return norm;
  }

  const allowed = supported.map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allowed.includes(norm)) return norm;
  if (norm === "none") return null;

  const nonNone = allowed.filter((s) => s !== "none");
  if (nonNone.length === 0) return null;

  const reqIdx = EFFORT_RANK.indexOf(norm as (typeof EFFORT_RANK)[number]);
  if (reqIdx === -1) return nonNone[0]!;

  // Find nearest supported non-none tier; break ties upward so we don't under-reason.
  let best = nonNone[0]!;
  let bestDist = Infinity;
  let bestIdx = -1;
  for (const cand of nonNone) {
    const idx = EFFORT_RANK.indexOf(cand as (typeof EFFORT_RANK)[number]);
    if (idx === -1) continue;
    const dist = Math.abs(idx - reqIdx);
    if (dist < bestDist || (dist === bestDist && idx > bestIdx)) {
      best = cand;
      bestDist = dist;
      bestIdx = idx;
    }
  }
  return best;
}

const FALLBACK_FREE_MODELS: Array<Record<string, any>> = [
  { id: "big-pickle", name: "Big Pickle", limit: { context: 200_000, output: 32_000 }, capabilities: { reasoning: { supported: true } } },
  {
    id: "deepseek-v4.1-flash-free",
    name: "DeepSeek V4.1 Flash 1214 Free",
    modalities: { input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp"] },
    limit: { context: 200_000, output: 32_000 },
    capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } },
  },
  { id: "flint-v1.1-free", name: "flint-v1.1-free", limit: { context: 262_144, output: 262_144 }, capabilities: { reasoning: { supported: true } } },
  {
    id: "hy4-flash-free",
    name: "hy4-flash-free",
    modalities: { input: ["text", "image/jpeg", "image/png", "image/webp", "image/gif"] },
    limit: { context: 1_048_576, output: 65_536 },
    capabilities: { reasoning: { supported: true, effort: ["none", "high"] } },
  },
  { id: "iceman-free", name: "iceman-free", limit: { context: 262_144, output: 131_072 }, capabilities: { reasoning: { supported: true } } },
  {
    id: "mimo-v2.6-flash-free",
    name: "mimo-v2.6-flash-free",
    modalities: { input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp"] },
    limit: { context: 200_000, output: 32_000 },
    capabilities: { reasoning: { supported: true } },
  },
  {
    id: "muse-ember-1.1-free",
    name: "muse-ember-1.1-free",
    modalities: { input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp"] },
    limit: { context: 1_048_576, output: 270_000 },
    capabilities: { reasoning: { supported: true, effort: ["minimal", "low", "medium", "high", "xhigh", "max"] } },
  },
  { id: "nemotron-3.5-lightning-free", name: "nemotron-3.5-lightning-free", limit: { context: 262_144, output: 262_144 }, capabilities: { reasoning: { supported: true } } },
  {
    id: "nemotron-3.5-super-vl-free",
    name: "nemotron-3.5-super-vl-free",
    modalities: { input: ["text", "image/jpeg", "image/png"] },
    limit: { context: 1_048_576, output: 131_072 },
    capabilities: { reasoning: { supported: true, effort: ["none", "minimal", "low", "medium", "high", "xhigh"] } },
  },
  {
    id: "subq-savant-1.4-free",
    name: "subq-savant-1.4-free",
    modalities: { input: ["text", "image/png", "image/jpeg", "image/webp"] },
    limit: { context: 4_194_304, output: 4_194_304 },
    capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } },
  },
];

function isFree(id: string): boolean {
  return /-free$/i.test(id) || id === "big-pickle";
}

function toModelInfo(raw: Record<string, any>): ModelInfo {
  const limit = raw.limit ?? {};
  const caps = raw.capabilities ?? {};
  const input = Array.isArray(raw.modalities?.input)
    ? raw.modalities.input
    : Array.isArray(caps.input)
      ? caps.input
      : ["text"];
  const rawEfforts = Array.isArray(caps.reasoning?.effort)
    ? caps.reasoning.effort.map((e: unknown) => String(e ?? "").trim().toLowerCase()).filter(Boolean)
    : undefined;
  return {
    id: String(raw.id),
    name: String(raw.name ?? raw.id),
    context: Number(limit.context ?? 128_000),
    output: Number(limit.output ?? 32_000),
    tools: caps.tools?.supported !== false && caps.tools !== false,
    vision: input.some((m: unknown) => {
      const s = String(m ?? "").trim().toLowerCase();
      return s === "image" || s.startsWith("image/");
    }),
    reasoning: !!(caps.reasoning?.supported ?? raw.reasoning),
    ...(rawEfforts && rawEfforts.length > 0 ? { reasoningEfforts: rawEfforts } : {}),
    raw,
  };
}

export class ModelRegistry {
  private models = new Map<string, ModelInfo>();
  private lastRefresh = 0;
  private readonly initAt = Date.now();
  private refreshing: Promise<void> | null = null;
  private pendingRefresh = false;
  private stopCtrl = new AbortController();
  private stopped = false;
  private refreshTimer?: ReturnType<typeof setInterval>;

  constructor(
    private cfg: Config,
    private readonly log: Logger,
    private readonly getProxyUrls?: () => string[],
    private readonly fetchTimeoutMs = 10_000,
  ) {
    for (const raw of FALLBACK_FREE_MODELS) {
      this.models.set(String(raw.id), toModelInfo(raw));
    }
  }

  get size(): number {
    return this.models.size;
  }

  setConfig(cfg: Config): void {
    this.cfg = cfg;
    if (cfg.freeModelsOnly) {
      for (const id of [...this.models.keys()]) {
        if (!isFree(id)) this.models.delete(id);
      }
    }
  }

  async refresh(): Promise<void> {
    if (this.stopped) return;
    if (this.refreshing) {
      this.pendingRefresh = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.pendingRefresh = false;
        await this.doRefresh();
      } while (this.pendingRefresh && !this.stopped);
    })().finally(() => {
      this.refreshing = null;
      this.pendingRefresh = false;
    });
    return this.refreshing;
  }

  private async fetchCatalogJson(
    proxyUrl: string | null,
    timeoutMs = 10_000,
  ): Promise<{ ok: true; body: { data?: Array<Record<string, any>> } } | { ok: false; status: number }> {
    return raceWithAbort(
      async (signal) => {
        const res = await fetch(this.cfg.upstreamModelsUrl, {
          headers: {
            accept: "application/json",
            authorization: `Bearer ${this.cfg.upstreamApiKey || "public"}`,
            "user-agent": this.cfg.userAgent,
            "x-opencode-client": "cli",
          },
          ...(proxyUrl ? { proxy: { url: proxyUrl, respectNoProxy: false } } : {}),
          signal,
        } as any);
        if (!res.ok) {
          void res.body?.cancel().catch(() => {});
          return { ok: false as const, status: res.status };
        }
        const body = (await res.json()) as { data?: Array<Record<string, any>> };
        return { ok: true as const, body };
      },
      timeoutMs,
      "models fetch timeout",
      this.stopCtrl.signal,
    );
  }

  private async doRefresh(): Promise<void> {
    try {
      if (this.stopped) return;
      if (this.cfg.egressMode === "proxy_only" && this.cfg.proxies.length === 0) {
        throw new Error("proxy_only mode has no proxies for model refresh");
      }
      // Do not leak the host IP to the model catalog endpoint when the
      // operator has configured proxies. Try healthy/preferred proxies in order
      // until one succeeds; `direct` mode deliberately stays direct.
      const configuredProxies =
        this.getProxyUrls?.() ?? this.cfg.proxies.map((p) => p.url);
      if (this.cfg.egressMode !== "direct" && !this.cfg.allowDirect && configuredProxies.length === 0) {
        throw new Error("no proxies available and allowDirect is disabled for model refresh");
      }
      const proxyUrls =
        this.cfg.egressMode !== "direct" && configuredProxies.length > 0
          ? configuredProxies
          : [null];
      let body: { data?: Array<Record<string, any>> } | null = null;
      let lastErr: unknown = null;
      for (const proxyUrl of proxyUrls) {
        if (this.stopped) return;
        try {
          const attempt = await this.fetchCatalogJson(proxyUrl, this.fetchTimeoutMs);
          if (!attempt.ok) {
            lastErr = new Error(`models endpoint returned ${attempt.status}`);
            continue;
          }
          body = attempt.body;
          break;
        } catch (err) {
          lastErr = err;
          if (this.stopped) return;
        }
      }
      if (!body) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "models refresh failed"));
      const data = Array.isArray(body.data) ? body.data : [];
      if (data.length === 0) throw new Error("empty model catalog");
      const next = new Map<string, ModelInfo>();
      for (const raw of data) {
        if (!raw?.id) continue;
        if (raw.type && raw.type !== "chat") continue;
        const id = String(raw.id);
        if (this.cfg.freeModelsOnly && !isFree(id)) continue;
        next.set(id, toModelInfo(raw));
      }
      if (next.size > 0) {
        this.models = next;
        this.lastRefresh = Date.now();
        this.log.info("model catalog refreshed", { models: next.size });
      }
    } catch (err) {
      this.log.warn("model refresh failed; using fallback catalog", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  start(): void {
    if (this.refreshTimer) return;
    this.stopped = false;
    this.stopCtrl = new AbortController();
    void this.refresh();
    this.refreshTimer = setInterval(() => void this.refresh(), 10 * 60_000);
    this.refreshTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.pendingRefresh = false;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    this.stopCtrl.abort(new Error("registry stopped"));
  }

  all(): ModelInfo[] {
    return [...this.models.values()];
  }

  get(id: string): ModelInfo | undefined {
    return this.models.get(id);
  }

  resolve(requested: string): { requested: string; upstream: string; info: ModelInfo } {
    const cleaned = requested.replace(/^opencode\//, "");
    const mapped = this.cfg.modelMap[requested] ?? this.cfg.modelMap[cleaned];
    const candidate = mapped ?? cleaned;

    const direct = this.models.get(candidate);
    if (direct) return { requested, upstream: direct.id, info: direct };

    const looksForeign =
      /^(claude|gpt|o[134]|codex|gemini|grok|deepseek|qwen|kimi|glm|minimax|mistral|llama)/i.test(candidate);
    if (this.cfg.modelFallback && (looksForeign || mapped)) {
      const fallback =
        this.models.get(this.cfg.defaultModel) ??
        toModelInfo({
          id: this.cfg.defaultModel,
          name: this.cfg.defaultModel,
          limit: { context: 128_000, output: 32_000 },
        });
      return { requested, upstream: fallback.id, info: fallback };
    }

    throw new GatewayError({
      status: 404,
      type: "not_found_error",
      message: `Model '${requested}' is not in the free catalog`,
      code: "model_not_found",
    });
  }

  openAIModel(m: ModelInfo): Record<string, unknown> {
    return {
      id: m.id,
      object: "model",
      created: Math.floor(this.lastRefresh / 1000) || 0,
      owned_by: "opencode",
      name: m.name,
      type: "chat",
      capabilities: {
        tools: m.tools,
        input: m.vision ? ["text", "image"] : ["text"],
        output: ["text"],
        reasoning: {
          supported: m.reasoning,
          ...(m.reasoningEfforts?.length ? { effort: m.reasoningEfforts } : {}),
        },
      },
      limit: { context: m.context, output: m.output },
    };
  }

  anthropicModel(m: ModelInfo): Record<string, unknown> {
    return {
      id: m.id,
      type: "model",
      display_name: m.name,
      created_at: new Date(this.lastRefresh || this.initAt).toISOString(),
    };
  }

  openAIList(): object {
    return {
      object: "list",
      data: this.all().map((m) => this.openAIModel(m)),
    };
  }

  anthropicList(): object {
    const items = this.all();
    return {
      data: items.map((m) => this.anthropicModel(m)),
      has_more: false,
      first_id: items[0]?.id ?? null,
      last_id: items.at(-1)?.id ?? null,
    };
  }
}
