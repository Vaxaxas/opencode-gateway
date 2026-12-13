export interface TextContentPart {
  type: "text";
  text: string;
}

export interface ImageContentPart {
  type: "image_url";
  image_url: { url: string; detail?: "auto" | "low" | "high" };
}

export type ChatContentPart = TextContentPart | ImageContentPart;

export function isCjk(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return (
    (c >= 0x2e80 && c <= 0x9fff) ||
    (c >= 0xac00 && c <= 0xd7af) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0x3040 && c <= 0x30ff) ||
    (c >= 0x31f0 && c <= 0x31ff)
  );
}

/** Cheap, model-agnostic approximation. Good enough for limits and count_tokens. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (isCjk(ch)) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
}

export function estimateJsonTokens(value: unknown): number {
  try {
    return estimateTokens(JSON.stringify(value));
  } catch {
    return 0;
  }
}

export function contentToText(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
          if (typeof p.input_text === "string") return p.input_text;
          if (typeof p.content === "string") return p.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof content === "object") {
    const p = content as Record<string, unknown>;
    if (typeof p.text === "string") return p.text;
  }
  return String(content);
}

export function normalizeEgressIp(raw: string): { ip: string; key: string } {
  let ip = raw.trim();
  if (ip.startsWith("[")) ip = ip.slice(1, ip.indexOf("]"));
  if (/^::ffff:/i.test(ip)) ip = ip.slice(7);
  if (ip.includes(":")) {
    // The upstream normalises IPv6 to /64 by keeping the first four hextets.
    const expanded = expandIpv6(ip.toLowerCase());
    const first4 = expanded.join(":");
    return { ip, key: `v6:${first4}::/64` };
  }
  return { ip, key: `v4:${ip}` };
}

function expandIpv6(ip: string): string[] {
  const [leftRaw, rightRaw] = ip.split("::");
  const left = leftRaw ? leftRaw.split(":") : [];
  const right = rightRaw ? rightRaw.split(":") : [];
  const missing = Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  const out: string[] = [];
  for (const g of groups) {
    if (g.includes(".")) {
      const [a, b, c, d] = g.split(".").map(Number);
      out.push(((a! << 8) | b!).toString(16), ((c! << 8) | d!).toString(16));
    } else {
      out.push(g.padStart(4, "0"));
    }
  }
  return out.slice(0, 4);
}

export function utcDay(ts = Date.now()): string {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}

export function nextUtcMidnight(ts = Date.now()): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

/** Parse an explicit HTTP Retry-After header into milliseconds, or null if absent/malformed. */
export function parseRetryAfterHeader(header: string | null, now = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return null;
}

export function retryAfterToMs(header: string | null, now = Date.now()): number {
  return parseRetryAfterHeader(header, now) ?? Math.max(0, nextUtcMidnight(now) - now);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function safeJsonParse<T = unknown>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - 20)) + "\n...[truncated]";
}

export function unixSeconds(ms = Date.now()): number {
  return Math.floor(ms / 1000);
}
