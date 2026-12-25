/* Configuration: flags over environment over the caller's defaults over the built-in ones. */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { LOG_LEVELS, type LogLevel } from "./log.ts";

export interface RelayConfig {
  readonly host: string;
  readonly port: number; // 0 = any free port
  readonly dataDir: string; // absolute
  readonly maxGroupBytes: number;
  readonly requestsPerMinute: number; // per group
  readonly maxGroups: number;
  readonly maxBodyBytes: number;
  readonly maxSnapshotBytes: number;
  readonly trustProxy: boolean; // per-IP limits read x-forwarded-for
  readonly logLevel: LogLevel;
  /** When set, creating a group needs the `facta-create-token` header. Environment only. */
  readonly createToken?: string;
}

const DEFAULTS = {
  host: "127.0.0.1",
  port: 8710,
  dataDir: "facta-relay-data",
  maxGroupBytes: 1_073_741_824,
  requestsPerMinute: 600,
  maxGroups: 32,
  maxBodyBytes: 524_288,
  maxSnapshotBytes: 67_108_864,
  trustProxy: false,
  logLevel: "info",
} as const satisfies RelayConfig;

type Key = keyof typeof DEFAULTS;

const FLAGS: Readonly<Record<Key, readonly [flag: string, env: string]>> = {
  host: ["host", "FACTA_RELAY_HOST"],
  port: ["port", "FACTA_RELAY_PORT"],
  dataDir: ["data-dir", "FACTA_RELAY_DATA_DIR"],
  maxGroupBytes: ["max-group-bytes", "FACTA_RELAY_MAX_GROUP_BYTES"],
  requestsPerMinute: ["requests-per-minute", "FACTA_RELAY_REQUESTS_PER_MINUTE"],
  maxGroups: ["max-groups", "FACTA_RELAY_MAX_GROUPS"],
  maxBodyBytes: ["max-body-bytes", "FACTA_RELAY_MAX_BODY_BYTES"],
  maxSnapshotBytes: ["max-snapshot-bytes", "FACTA_RELAY_MAX_SNAPSHOT_BYTES"],
  trustProxy: ["trust-proxy", "FACTA_RELAY_TRUST_PROXY"],
  logLevel: ["log-level", "FACTA_RELAY_LOG_LEVEL"],
};
const TOKEN_ENV = "FACTA_RELAY_CREATE_TOKEN";

const integer = (min: number, max: number) =>
  z
    .union([z.number(), z.string().regex(/^[0-9]+$/).transform(Number)])
    .pipe(z.number().int().min(min).max(max));
const count = integer(1, Number.MAX_SAFE_INTEGER);

const ConfigSchema = z.object({
  host: z.string().min(1),
  port: integer(0, 65_535),
  dataDir: z.string().min(1),
  maxGroupBytes: count,
  requestsPerMinute: count,
  maxGroups: count,
  maxBodyBytes: count,
  maxSnapshotBytes: count,
  trustProxy: z.union([z.boolean(), z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1")]),
  logLevel: z.enum(LOG_LEVELS),
});

function parseFlags(argv: readonly string[]): Record<string, string | boolean | undefined> {
  const options = Object.fromEntries(
    Object.values(FLAGS).map(([flag]) => [flag, { type: flag === "trust-proxy" ? ("boolean" as const) : ("string" as const) }]),
  );
  return parseArgs({ args: [...argv], options, allowPositionals: false, strict: true }).values;
}

/** An empty token is refused: read as "unset" it would open group creation to anyone. */
function createToken(env: Readonly<Record<string, string | undefined>>, fallback: string | undefined): string | undefined {
  const token = env[TOKEN_ENV] ?? fallback;
  if (token === "") throw new Error(`${TOKEN_ENV} is set but empty; unset it or give it a value`);
  return token;
}

/** Throws an Error whose message names what is wrong. */
export function parseRelayConfig(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  defaults: Partial<RelayConfig> = {},
): RelayConfig {
  const flags = parseFlags(argv);
  const raw = Object.fromEntries(
    (Object.keys(FLAGS) as Key[]).map((key) => {
      const [flag, variable] = FLAGS[key];
      const fromEnv = env[variable] === "" ? undefined : env[variable];
      return [key, flags[flag] ?? fromEnv ?? defaults[key] ?? DEFAULTS[key]];
    }),
  );
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => {
      const [flag, variable] = FLAGS[issue.path[0] as Key];
      return `--${flag} (${variable})`;
    });
    throw new Error(`Invalid value for ${[...new Set(names)].join(", ")}`);
  }
  const token = createToken(env, defaults.createToken);
  return { ...parsed.data, dataDir: resolve(parsed.data.dataDir), ...(token === undefined ? {} : { createToken: token }) };
}
