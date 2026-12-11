import type { LogLevel } from "../config.ts";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, none: 100 };

export class Logger {
  constructor(
    private readonly level: LogLevel,
    private readonly base: Record<string, unknown> = {},
  ) {}

  child(fields: Record<string, unknown>): Logger {
    return new Logger(this.level, { ...this.base, ...fields });
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.write("debug", message, fields);
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.write("info", message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.write("warn", message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.write("error", message, fields);
  }

  private write(level: Exclude<LogLevel, "none">, message: string, fields?: Record<string, unknown>): void {
    if (LEVELS[level] < LEVELS[this.level] || this.level === "none") return;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg: message,
      ...this.base,
      ...fields,
    });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }
}

export function maskSecret(value: string): string {
  if (!value) return value;
  if (value.length <= 8) return "***";
  // Only reveal a short suffix; revealing a prefix plus suffix leaks most of
  // a short API key.
  return `***${value.slice(-4)}`;
}
