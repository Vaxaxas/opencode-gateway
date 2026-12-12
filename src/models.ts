import type { Config } from "./config.ts";
import type { Logger } from "./util/log.ts";
import { GatewayError } from "./util/errors.ts";

export interface ModelInfo {
  id: string;
  name: string;
  context: number;
  output: number;
  tools: boolean;
  vision: boolean;
  reasoning: boolean;
  raw: Record<string, unknown>;
}

const FALLBACK_FREE_MODELS = [
  "big-pickle",
  "deepseek-v4.1-flash-free",
  "flint-v1.1-free",
  "hy4-flash-free",
  "iceman-free",
  "mimo-v2.6-flash-free",
  "muse-ember-1.1-free",
  "nemotron-3.5-lightning-free",
  "nemotron-3.5-super-vl-free",
  "seaglass-alpha-free",
  "subq-savant-1.4-free",
  "tidepool-alpha-free",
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
  return {
    id: String(raw.id),
    name: String(raw.name ?? raw.id),
    context: Number(limit.context ?? 128_000),
    output: Number(limit.output ?? 32_000),
    tools: caps.tools?.supported !== false && caps.tools !== false,
    vision: input.some((m: unknown) => {
      const s = String(m ?? "").toLowerCase();
      return s === "image" || s.startsWith("image/");
    }),
    reasoning: !!(caps.reasoning?.supported ?? raw.reasoning),
    raw,
  };
}

export class ModelRegistry {
  private models = new Map<string, ModelInfo>();
  private lastRefresh = 0;
  private refreshing: Promise<void> | null = null;
  private pendingRefresh = false;
  private activeCtrl: AbortController | null = null;
  private stopReject: ((err: Error) => void) | null = null;
  private stopped = false;
  private refreshTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly cfg: Config,
    private readonly log: Logger,
    private readonly getProxyUrls?: () => string[],
    private readonly fetchTimeoutMs = 10_000,
  ) {
    for (const id of FALLBACK_FREE_MODELS) {
      this.models.set(id, toModelInfo({ id, name: id, limit: { context: 128_000, output: 32_000 } }));
    }
  }

  get size(): number {
    return this.models.size;
  }

  async refresh(): Promise<void> {
    if (this.refreshing) {
      this.pendingRefresh = true;
      return this.refreshing;
    }
    this.stopped = false;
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
    const ctrl = new AbortController();
    this.activeCtrl = ctrl;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      this.stopReject = reject;
      timer = setTimeout(() => {
        ctrl.abort(new Error("models fetch timeout"));
        reject(new Error("models fetch timeout"));
      }, timeoutMs);
    });
    try {
      const work = (async () => {
        const res = await fetch(this.cfg.upstreamModelsUrl, {
          headers: {
            accept: "application/json",
            authorization: `Bearer ${this.cfg.upstreamApiKey || "public"}`,
            "user-agent": this.cfg.userAgent,
            "x-opencode-client": "cli",
          },
          ...(proxyUrl ? { proxy: { url: proxyUrl, respectNoProxy: false } } : {}),
          signal: ctrl.signal,
        } as any);
        if (!res.ok) {
          void res.body?.cancel().catch(() => {});
          return { ok: false as const, status: res.status };
        }
        const body = (await res.json()) as { data?: Array<Record<string, any>> };
        return { ok: true as const, body };
      })();
      // Prevent unhandled rejections if the deadline/stop wins and ctrl.abort() rejects work later.
      work.catch(() => {});
      return await Promise.race([work, deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      if (this.activeCtrl === ctrl) this.activeCtrl = null;
      this.stopReject = null;
    }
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
          ? configuredProxies.slice(0, 6)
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
    void this.refresh();
    this.refreshTimer = setInterval(() => void this.refresh(), 10 * 60_000);
    this.refreshTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.pendingRefresh = false;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    this.activeCtrl?.abort(new Error("registry stopped"));
    this.stopReject?.(new Error("registry stopped"));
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

    const fallback = this.models.get(this.cfg.defaultModel);
    if (!fallback && this.cfg.modelFallback) {
      // The catalog has not loaded and the default is not in the fallback set.
      const info = toModelInfo({
        id: this.cfg.defaultModel,
        name: this.cfg.defaultModel,
        limit: { context: 128_000, output: 32_000 },
      });
      return { requested, upstream: info.id, info };
    }

    const looksForeign =
      /^(claude|gpt|o[134]|codex|gemini|grok|deepseek|qwen|kimi|glm|minimax|mistral|llama)/i.test(candidate);
    if (this.cfg.modelFallback && (looksForeign || mapped)) {
      return { requested, upstream: fallback!.id, info: fallback! };
    }

    throw new GatewayError({
      status: 404,
      type: "not_found_error",
      message: `Model '${requested}' is not in the free catalog`,
      code: "model_not_found",
    });
  }

  openAIList(): object {
    return {
      object: "list",
      data: this.all().map((m) => ({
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
          reasoning: { supported: m.reasoning },
        },
        limit: { context: m.context, output: m.output },
      })),
    };
  }

  anthropicList(): object {
    return {
      data: this.all().map((m) => ({
        id: m.id,
        type: "model",
        display_name: m.name,
        created_at: new Date(this.lastRefresh || Date.now()).toISOString(),
      })),
      has_more: false,
      first_id: this.all()[0]?.id ?? null,
      last_id: this.all().at(-1)?.id ?? null,
    };
  }
}
