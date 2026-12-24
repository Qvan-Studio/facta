/*
 * JSON lines: ts, level, msg and a fixed set of request fields. Bodies, signatures, nonces, paths
 * and the create token have no field to go in.
 */
import type { Now } from "./clock.ts";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LogFields {
  readonly method?: string | undefined;
  readonly route?: string;
  readonly status?: number;
  readonly ms?: number;
  readonly errName?: string;
}

export type Log = (level: LogLevel, msg: string, fields?: LogFields) => void;

export function createLog(threshold: LogLevel, write: (line: string) => void, now: Now): Log {
  return (level, msg, fields = {}) => {
    if (LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(threshold)) return;
    write(JSON.stringify({ ts: new Date(now()).toISOString(), level, msg, ...fields }));
  };
}
