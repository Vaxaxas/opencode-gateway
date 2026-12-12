import { loadConfig, maskedProxy } from "../src/config.ts";
import { probeEgress } from "../src/pool/probe.ts";
import { buildEnvBlock, buildUpstreamHeaders, mergeCoreTools } from "../src/identity.ts";
import { mintProjectId, mintSessionId } from "../src/util/ids.ts";

if (import.meta.main) {
  const cfg = loadConfig();
  const infer = process.argv.includes("--infer");
  const proxyArg = process.argv.find((a) => a.startsWith("--proxy="))?.slice("--proxy=".length);
  const proxy = proxyArg ? { id: "cli", label: "cli", url: proxyArg } : null;

  console.log(
    JSON.stringify({
      upstream: cfg.upstreamBaseUrl,
      models: cfg.upstreamModelsUrl,
      proxy: proxy ? maskedProxy(proxy.url) : "direct",
      version: cfg.opencodeVersion,
    }),
  );

  const probe = await probeEgress(proxy, cfg);
  console.log(JSON.stringify({ probe }));

  try {
    const res = await fetch(cfg.upstreamModelsUrl, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${cfg.upstreamApiKey}`,
        "user-agent": cfg.userAgent,
        "x-opencode-client": "cli",
      },
      proxy: proxy ? { url: proxy.url, respectNoProxy: false } : false,
      signal: AbortSignal.timeout(15_000),
    } as any);
    const body = await res.text();
    console.log(JSON.stringify({ modelsStatus: res.status, modelsBody: body.slice(0, 500) }));
  } catch (err) {
    console.log(JSON.stringify({ modelsError: err instanceof Error ? err.message : String(err) }));
  }

  if (infer) {
    const session = mintSessionId("cli-probe", Date.now());
    const project = mintProjectId(cfg.opencodeWorkdir);
    const messages = cfg.injectEnvBlock
      ? [
          { role: "system", content: buildEnvBlock(cfg) },
          { role: "user", content: "Reply with exactly: pong" },
        ]
      : [{ role: "user", content: "Reply with exactly: pong" }];
    const tools = mergeCoreTools([], cfg).tools;
    const body: Record<string, unknown> = {
      model: cfg.defaultModel,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 64,
    };
    if (tools.length > 0) {
      body.tools = tools;
      body.tool_choice = "none";
    }
    const started = Date.now();
    try {
      const res = await fetch(`${cfg.upstreamBaseUrl}/chat/completions`, {
        method: "POST",
        headers: buildUpstreamHeaders(cfg, session, project),
        body: JSON.stringify(body),
        proxy: proxy ? { url: proxy.url, respectNoProxy: false } : false,
        signal: AbortSignal.timeout(120_000),
      } as any);
      const text = await res.text();
      const events = parseSseText(text);
      console.log(
        JSON.stringify({
          inferStatus: res.status,
          retryAfter: res.headers.get("retry-after"),
          ms: Date.now() - started,
          events: events.slice(0, 8),
          body: events.length === 0 ? text.slice(0, 800) : undefined,
        }),
      );
    } catch (err) {
      console.log(JSON.stringify({ inferError: err instanceof Error ? err.message : String(err) }));
    }
  }
}

export function parseSseText(text: string): unknown[] {
  const out: unknown[] = [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (const block of normalized.split("\n\n")) {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // ignore
    }
  }
  return out;
}
