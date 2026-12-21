import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { LOG_KEEP, LOG_ROTATE_BYTES } from "./limits.ts";

/*
 * JSON-lines logger with size rotation and a field guard. Messages are fixed strings: never put
 * user data in `msg`. Fields that can carry user text or secrets are replaced by their length.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

export interface LoggerOptions {
  file: string;
  level: LogLevel;
  rotateBytes?: number;
  keep?: number;
}

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const GUARDED = new Set(["prompt", "text", "content", "memory", "query", "transcript", "body", "token", "url", "seed"]);
const RESERVED = new Set(["ts", "level", "msg"]);

function guardFields(fields: LogFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || RESERVED.has(key)) continue;
    out[key] = GUARDED.has(key.toLowerCase()) && value !== null ? { omitted: true, length: String(value).length } : value;
  }
  return out;
}

/** `.log.<keep>` is dropped, `.log.<n>` becomes `.log.<n+1>`, `.log` becomes `.log.1`. */
function rotate(file: string, keep: number): void {
  rmSync(`${file}.${keep}`, { force: true });
  for (let n = keep - 1; n >= 1; n--) {
    try {
      renameSync(`${file}.${n}`, `${file}.${n + 1}`);
    } catch {
      // That generation does not exist yet.
    }
  }
  renameSync(file, `${file}.1`);
}

function currentSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

export function createLogger(opts: LoggerOptions): Logger {
  const rotateBytes = opts.rotateBytes ?? LOG_ROTATE_BYTES;
  const keep = opts.keep ?? LOG_KEEP;
  const threshold = RANK[opts.level];
  let size = currentSize(opts.file);

  function write(level: LogLevel, msg: string, fields: LogFields): void {
    if (RANK[level] < threshold) return;
    const line = `${JSON.stringify({ ts: new Date().toISOString(), level, msg, ...guardFields(fields) })}\n`;
    const bytes = Buffer.byteLength(line);
    // Logging is best effort: a full disk or a missing directory must not take the daemon down.
    try {
      mkdirSync(dirname(opts.file), { recursive: true, mode: 0o700 });
      if (size > 0 && size + bytes > rotateBytes) {
        rotate(opts.file, keep);
        size = 0;
      }
      appendFileSync(opts.file, line, { mode: 0o600 });
      size += bytes;
    } catch {
      size = currentSize(opts.file);
    }
  }

  function make(base: LogFields): Logger {
    const at = (level: LogLevel) => (msg: string, fields?: LogFields) => write(level, msg, { ...base, ...fields });
    return {
      debug: at("debug"),
      info: at("info"),
      warn: at("warn"),
      error: at("error"),
      child: (fields) => make({ ...base, ...fields }),
    };
  }
  return make({});
}
