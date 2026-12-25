import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { FactaPaths } from "./paths.ts";
import { writeFileAtomic } from "./secure-fs.ts";

export const DEFAULT_OLLAMA_MODEL = "qwen2.5:7b-instruct";
export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";

const KEY_FIELDS = ["apiKey", "key", "token", "secret"];
const KEY_ADVICE =
  "extraction: put the key in an environment variable and set apiKeyEnv; Facta never stores API keys in config.json";
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

export const isLoopbackUrl = (url: string): boolean => LOOPBACK_HOSTS.includes(new URL(url).hostname);

/** An http(s) URL that carries no credential: those belong in the environment. */
function isPlainHttpUrl(url: string): boolean {
  const { protocol, username, password, search, hash } = new URL(url);
  return (protocol === "http:" || protocol === "https:") && `${username}${password}${search}${hash}` === "";
}

/**
 * The origin of a relay URL, or null: https, or http on this machine only, and nothing after the
 * host (the relay is served at the root). The same rule `transport-http` applies.
 */
export function relayOrigin(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const secure = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackUrl(value));
  const bare = `${url.username}${url.password}${url.search}${url.hash}` === "" && url.pathname === "/";
  return secure && bare ? url.origin : null;
}

const relaySchema = z.object({
  url: z.string().transform((value, ctx) => {
    const origin = relayOrigin(value);
    if (origin !== null) return origin;
    ctx.addIssue({ code: "custom", message: "must be https://host[:port], or http: for this machine" });
    return z.NEVER;
  }),
});

/** A day: a longer timer would overflow and fire at once. */
const MAX_INTERVAL_SECONDS = 86_400;

const syncSchema = z.object({
  mode: z.enum(["auto", "manual"]).default("auto"),
  intervalSeconds: z.number().int().min(1).max(MAX_INTERVAL_SECONDS).default(30),
});
export type SyncConfig = z.infer<typeof syncSchema>;

const extractionFields = z
  .strictObject({
    enabled: z.boolean().default(false),
    provider: z.enum(["ollama", "openai-compatible"]).default("ollama"),
    model: z.string().min(1).max(200).optional(),
    baseUrl: z.url().optional(),
    apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/).optional(),
    transcriptRoots: z.array(z.string().min(1).refine(isAbsolute, "must be an absolute path")).max(8).optional(),
  })
  .superRefine((config, ctx) => {
    const fail = (path: string, message: string): void => void ctx.addIssue({ code: "custom", path: [path], message });
    if (config.baseUrl !== undefined && URL.canParse(config.baseUrl) && !isPlainHttpUrl(config.baseUrl)) {
      fail("baseUrl", "must be an http or https URL without credentials, query or fragment");
      return;
    }
    if (config.provider !== "openai-compatible") return;
    for (const field of ["baseUrl", "model", "apiKeyEnv"] as const) {
      if (config[field] === undefined) fail(field, `openai-compatible needs ${field}`);
    }
    const url = config.baseUrl;
    if (url !== undefined && URL.canParse(url) && new URL(url).protocol !== "https:" && !isLoopbackUrl(url)) {
      fail("baseUrl", "must use https unless the host is 127.0.0.1, localhost or [::1]");
    }
  });

/** The key check runs first, so a pasted key gets advice instead of "unrecognized key". */
export const ExtractionConfigSchema = z.preprocess((raw, ctx) => {
  if (typeof raw === "object" && raw !== null && KEY_FIELDS.some((field) => field in raw)) {
    ctx.addIssue({ code: "custom", message: KEY_ADVICE });
    return z.NEVER;
  }
  return raw;
}, extractionFields);
export type ExtractionConfig = z.infer<typeof extractionFields>;

/**
 * A loose object on purpose: an older daemon must not reject a config.json a newer `init` wrote.
 * That does not cover `extraction`, which is strict: a field it does not know fails the whole file.
 */
export const FactaConfigSchema = z.looseObject({
  daemon: z.object({ httpPort: z.number().int().min(0).max(65535).default(0) }).default({ httpPort: 0 }),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  extraction: ExtractionConfigSchema.optional(),
  relay: relaySchema.nullable().default(null),
  sync: syncSchema.default({ mode: "auto", intervalSeconds: 30 }),
});
export type FactaConfig = z.infer<typeof FactaConfigSchema>;

/** Off unless the user turned it on. */
export function extractionEnabled(config: FactaConfig): boolean {
  return config.extraction?.enabled === true;
}

/**
 * Sets `relay.url` and leaves every other key as the file has it. The caller has validated the
 * file with `loadConfig` and the URL with `relayOrigin`.
 */
export async function saveRelayUrl(paths: FactaPaths, url: string): Promise<void> {
  const text = await readFile(paths.config, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const next = { ...(JSON.parse(text) as Record<string, unknown>), relay: { url } };
  await writeFileAtomic(paths.config, `${JSON.stringify(next, null, 2)}\n`);
}

/** A custom message is one of ours and fixed; zod's own could name what the file holds. */
function describeIssue(issue: z.core.$ZodIssue): string {
  const path = issue.path.length === 0 ? "(root)" : issue.path.join(".");
  return issue.code === "custom" ? `${path} (${issue.message})` : path;
}

/** Missing file gives the defaults. An invalid known key fails and names the key's path, never its value. */
export async function loadConfig(paths: FactaPaths): Promise<FactaConfig> {
  let text: string;
  try {
    text = await readFile(paths.config, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return FactaConfigSchema.parse({});
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("config.json is not valid JSON");
  }
  const parsed = FactaConfigSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  const where = parsed.error.issues.map(describeIssue).join(", ");
  throw new Error(`config.json is invalid at: ${where}`);
}
