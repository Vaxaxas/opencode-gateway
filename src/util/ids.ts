import { createHash, createHmac, randomBytes } from "node:crypto";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const HEX = "0123456789abcdef";

function digitsFromBytes(bytes: Uint8Array, alphabet: string, length: number): string {
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  let n = BigInt("0x" + (hex || "0"));
  const base = BigInt(alphabet.length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out = alphabet[Number(n % base)] + out;
    n /= base;
  }
  return out;
}

function timePart(ts: number, counter: number): string {
  const n = BigInt(ts) * 0x1000n + BigInt(counter & 0xfff);
  const a = ~n;
  let out = "";
  for (let d = 0; d < 6; d++) {
    out += Number((a >> BigInt(40 - 8 * d)) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  }
  return out;
}

/**
 * OpenCode Identifier.descending(): ses_<12 hex><14 base62>.
 * The timestamp is the session creation time, not the request time, so the
 * same conversation keeps a stable upstream identity.
 */
export function mintSessionId(seed: string, createdAt = Date.now()): string {
  const digest = createHmac("sha256", "opencode-session").update(seed).digest();
  // OpenCode's descending ID encodes ~counter in the low 12 bits; the free-tier
  // gate rejects counters >= 64 as synthetic. Keep it in 1..16 like a real CLI.
  const counter = (digest.readUInt16BE(0) & 0x0f) + 1;
  const rand = digitsFromBytes(digest.subarray(2, 18), BASE62, 14);
  return `ses_${timePart(createdAt, counter)}${rand}`;
}

/**
 * Derive a deterministic per-egress creation timestamp shifted backwards by
 * 1s..1h so the same conversation failing over or moving across distinct exit
 * IPs never shares an identical millisecond prefix in `ses_<12hex><14base62>`.
 */
export function egressScopedCreatedAt(baseMs: number, seed: string): number {
  const digest = createHmac("sha256", "opencode-egress-created").update(seed).digest();
  const offsetMs = 1_000 + (digest.readUInt32BE(0) % 3_600_000);
  return Math.max(1, baseMs - offsetMs);
}

export function isSessionId(value: string): boolean {
  return /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(value);
}

export function mintMessageId(seed: string, ts = Date.now()): string {
  const digest = createHmac("sha256", "opencode-message").update(seed + ts).digest();
  const counter = (digest.readUInt16BE(0) & 0x0f) + 1;
  return `msg_${timePart(ts, counter)}${digitsFromBytes(digest.subarray(2, 18), BASE62, 14)}`;
}

export function mintProjectId(seed = "opencode-gateway"): string {
  return createHmac("sha256", "opencode-project").update(seed).digest("hex").slice(0, 40);
}

export function mintResponseId(): string {
  return `resp_${digitsFromBytes(randomBytes(24), HEX, 48)}`;
}

export function mintResponseItemId(prefix = "item"): string {
  return `${prefix}_${digitsFromBytes(randomBytes(16), BASE62, 24)}`;
}

export function mintAnthropicMessageId(): string {
  return `msg_${digitsFromBytes(randomBytes(16), BASE62, 24)}`;
}

export function mintToolUseId(): string {
  return `toolu_${digitsFromBytes(randomBytes(16), BASE62, 24)}`;
}

export function mintCallId(): string {
  return `call_${digitsFromBytes(randomBytes(16), BASE62, 24)}`;
}

export function mintFunctionCallItemId(): string {
  return `fc_${digitsFromBytes(randomBytes(16), BASE62, 24)}`;
}

export function mintReasoningItemId(): string {
  return `rs_${digitsFromBytes(randomBytes(16), BASE62, 24)}`;
}

export function mintMessageItemId(): string {
  return `msg_${digitsFromBytes(randomBytes(16), BASE62, 24)}`;
}

export function hashKey(...parts: Array<string | Buffer>): string {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest("hex");
}

export function shortHash(...parts: Array<string | Buffer>): string {
  return hashKey(...parts).slice(0, 24);
}

export function signThinking(text: string, seed: string): string {
  return createHmac("sha256", seed).update("thinking\0").update(text).digest("base64");
}

/** W3C traceparent + B3 single header, matching the CLI's telemetry shape. */
export function traceHeaders(): Record<string, string> {
  const trace = digitsFromBytes(randomBytes(16), HEX, 32);
  const span = digitsFromBytes(randomBytes(8), HEX, 16);
  const parent = digitsFromBytes(randomBytes(8), HEX, 16);
  return {
    traceparent: `00-${trace}-${span}-01`,
    b3: `${trace}-${span}-1-${parent}`,
  };
}

export function randomId(prefix: string, length = 24): string {
  return prefix + digitsFromBytes(randomBytes(18), BASE62, length);
}
