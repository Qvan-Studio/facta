import { z } from "zod";
import { memoryContentSchema, memoryScopeSchema, opIdSchema } from "../core/op/schemas.ts";
import { headsSchema, syncStatusSchema } from "../core/sync/status-schema.ts";

/*
 * Every socket method: params and result schemas. Both sides validate with these, so version skew
 * fails loudly. The services (src/app) win over the issue text: result shapes mirror what the
 * services return (see test/ipc/methods-contract.test.ts in phase B).
 *
 * `daemon.*` methods take no params: the server treats missing params as `{}`.
 */

const MAX_TEXT = 4000;
const MAX_QUERY = 2000;
const MAX_TAGS = 32;
const MAX_TAG_CHARS = 64;
const MAX_RECALL_LIMIT = 20;
/** As many forks as one status answer lists. */
const MAX_SEEN_FORKS = 500;
/** As many ignored ops as one status answer lists. */
const MAX_SEEN_IGNORED = 500;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Same shape as the services' CallContext, plus `cwd` (the daemon resolves the repo scope from it). */
export const ClientContextSchema = z.strictObject({
  cwd: z.string().min(1).max(4096).optional(),
  agent: z.string().regex(/^[a-z0-9._-]{1,64}$/),
  sessionId: z.string().min(1).max(128).optional(),
});
export type ClientContext = z.infer<typeof ClientContextSchema>;

const KindSchema = memoryContentSchema.shape.kind;
const WireSourceSchema = z.enum(["manual", "agent"]); // 'extracted' is never accepted over the socket
const TagsSchema = z.array(z.string().min(1).max(MAX_TAG_CHARS)).max(MAX_TAGS);
const WarningsSchema = z.array(z.string());
const RedactionsSchema = z.array(z.strictObject({ kind: z.string(), count: z.number().int().positive() }));
const IdSchema = opIdSchema;
const NoParamsSchema = z.strictObject({});

export const MemoryViewSchema = z.strictObject({
  id: IdSchema,
  scope: memoryScopeSchema,
  kind: KindSchema,
  tags: z.array(z.string()),
  text: z.string(),
  pinned: z.boolean(),
  score: z.number(),
});
export type MemoryView = z.infer<typeof MemoryViewSchema>;

export const HistoryVersionSchema = z.strictObject({
  id: IdSchema,
  deviceId: z.string(),
  hlc: z.string(),
  createdAt: z.number().int(), // epoch ms, as the service returns it
  status: z.enum(["live", "superseded", "forgotten", "expired"]),
  trimmedBy: z.string().nullable(),
  forgottenBy: z.string().nullable(),
  text: z.string().nullable(), // null when the content part was dropped
  origin: z.strictObject({ agent: z.string().optional(), sessionId: z.string().optional() }).nullable(),
});

export const HistoryEventSchema = z.strictObject({
  opId: z.string(),
  type: z.string(),
  deviceId: z.string(),
  hlc: z.string(),
});

export const MemoryCountsSchema = z.strictObject({
  total: z.number().int().nonnegative(),
  byScope: z.array(z.strictObject({ scope: memoryScopeSchema, count: z.number().int().positive() })),
});
export type MemoryCounts = z.infer<typeof MemoryCountsSchema>;

/** Present only while extraction is on. Counts and codes: never a key or transcript text. */
export const ExtractionStatusSchema = z.strictObject({
  enabled: z.boolean(),
  provider: z.enum(["ollama", "openai-compatible"]),
  model: z.string(),
  apiKeyPresent: z.boolean(),
  queued: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  doneLast30Days: z.number().int().nonnegative(),
  lastErrorCode: z.string().nullable(),
});
export type ExtractionStatus = z.infer<typeof ExtractionStatusSchema>;

const CountSchema = z.number().int().nonnegative();

/** What one `sync.push`, `sync.pull` or `sync.run` moved. `held` is what still waits afterwards. */
export const SyncRunSchema = z.strictObject({
  pushed: CountSchema,
  pulled: CountSchema,
  held: CountSchema,
  rejected: CountSchema,
  conflicts: CountSchema,
});
export type SyncRun = z.infer<typeof SyncRunSchema>;

/** A dry run: what a pull would see. `excerpt` is memory text, for the user's terminal only. */
export const SyncPreviewSchema = SyncRunSchema.extend({
  preview: z
    .array(
      z.strictObject({
        deviceId: z.string(),
        opType: z.string(),
        scope: z.string().nullable(),
        excerpt: z.string().nullable(),
        hlc: z.string(),
      }),
    )
    .optional(),
  /** Entries left out so the answer fits one frame. */
  previewOmitted: CountSchema.optional(),
});
export type SyncPreview = z.infer<typeof SyncPreviewSchema>;

/** The longest relay create token the daemon takes. */
export const MAX_CREATE_TOKEN_CHARS = 1024;

export const METHODS = {
  "memory.remember": {
    params: z.strictObject({
      ctx: ClientContextSchema,
      text: z.string().min(1).max(MAX_TEXT),
      scope: z.enum(["repo", "global"]).optional(),
      kind: KindSchema.optional(),
      tags: TagsSchema.optional(),
      source: WireSourceSchema.optional(), // the handler defaults it to 'agent'
    }),
    result: z.strictObject({
      id: IdSchema,
      action: z.enum(["created", "revised"]),
      revisedId: IdSchema.nullable(),
      scope: memoryScopeSchema, // the scope the handler resolved; not part of the service result
      related: z.array(IdSchema),
      similar: z.array(z.strictObject({ id: IdSchema, text: z.string() })),
      redactions: RedactionsSchema,
      warnings: WarningsSchema,
    }),
  },
  "memory.recall": {
    params: z.strictObject({
      ctx: ClientContextSchema,
      query: z.string().min(1).max(MAX_QUERY),
      limit: z.number().int().min(1).max(MAX_RECALL_LIMIT).optional(),
      scope: z.enum(["repo", "global", "all"]).optional(), // the handler defaults it to 'all'
    }),
    result: z.strictObject({ memories: z.array(MemoryViewSchema), warnings: WarningsSchema }),
  },
  "memory.update": {
    params: z.strictObject({
      ctx: ClientContextSchema,
      id: IdSchema,
      text: z.string().min(1).max(MAX_TEXT),
      kind: KindSchema.optional(),
      tags: TagsSchema.optional(),
      source: WireSourceSchema.optional(),
    }),
    result: z.strictObject({ id: IdSchema, revisedId: IdSchema, redactions: RedactionsSchema, warnings: WarningsSchema }),
  },
  "memory.forget": {
    params: z.strictObject({ ctx: ClientContextSchema, id: IdSchema }),
    result: z.strictObject({ status: z.enum(["forgotten", "already_forgotten"]), versions: z.array(IdSchema) }),
  },
  "memory.pin": {
    params: z.strictObject({ ctx: ClientContextSchema, id: IdSchema, pinned: z.boolean() }),
    result: z.strictObject({ changed: z.boolean() }),
  },
  "memory.context": {
    params: z.strictObject({ ctx: ClientContextSchema }),
    result: z.strictObject({ text: z.string(), includedIds: z.array(IdSchema), warnings: WarningsSchema }),
  },
  "memory.history": {
    params: z.strictObject({ ctx: ClientContextSchema, id: IdSchema }),
    result: z.strictObject({ versions: z.array(HistoryVersionSchema), events: z.array(HistoryEventSchema) }),
  },
  /** Socket only: the code logs a browser in to the viewer. */
  "viewer.launchCode": {
    params: NoParamsSchema,
    result: z.strictObject({
      // The CLI hands this to the platform's opener, so only the daemon's own shape is accepted.
      url: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{1,5}\/viewer#code=[A-Za-z0-9_-]{43}$/),
      expiresAt: z.iso.datetime(),
    }),
  },
  "daemon.status": {
    params: NoParamsSchema,
    result: z.strictObject({
      pid: z.number().int().positive(),
      daemonVersion: z.string(),
      protocolVersion: z.string(),
      httpPort: z.number().int().min(0).max(65535).nullable(),
      startedAt: z.iso.datetime(),
      embedBacklog: z.number().int().nonnegative(),
      deviceId: z.string(),
      /** Live memories; a scope with none is left out. */
      memories: MemoryCountsSchema,
      extraction: ExtractionStatusSchema.optional(),
    }),
  },
  /** `facta pair`: the daemon stamps and commits the DeviceAdd, so one clock orders this device's ops. */
  "sync.addDevice": {
    params: z.strictObject({ key: z.string().max(64), kemPublicKey: z.string().max(2048), name: z.string().max(64) }),
    result: z.strictObject({ opId: z.string() }),
  },
  /** `facta device remove`: `notSent` says why the relay does not have it yet. */
  "sync.removeDevice": {
    params: z.strictObject({ deviceId: z.string().max(64) }),
    result: z.strictObject({ notSent: z.string().nullable() }),
  },
  "sync.push": { params: NoParamsSchema, result: SyncRunSchema },
  "sync.pull": { params: z.strictObject({ dryRun: z.boolean().optional() }), result: SyncPreviewSchema },
  "sync.run": { params: z.strictObject({ resync: z.boolean().optional() }), result: SyncRunSchema },
  /** `createToken`: from `init`'s environment, for this one registration; the daemon keeps it nowhere. */
  "sync.register": {
    params: z.strictObject({ createToken: z.string().min(1).max(MAX_CREATE_TOKEN_CHARS).optional() }),
    result: z.strictObject({ result: z.enum(["registered", "already-registered"]) }),
  },
  "sync.status": {
    params: NoParamsSchema,
    result: z.strictObject({ sync: syncStatusSchema, heads: headsSchema }),
  },
  /** The CLI's receipt for the forks of a `sync.status` answer it has shown. */
  "sync.forksSeen": {
    params: z.strictObject({ ids: z.array(IdSchema).max(MAX_SEEN_FORKS) }),
    result: z.strictObject({ ok: z.literal(true) }),
  },
  /** The same receipt for its ops ignored after a resync. */
  "sync.ignoredSeen": {
    params: z.strictObject({ ids: z.array(IdSchema).max(MAX_SEEN_IGNORED) }),
    result: z.strictObject({ ok: z.literal(true) }),
  },
  "daemon.shutdown": { params: NoParamsSchema, result: z.strictObject({ ok: z.literal(true) }) },
} as const;

export type MethodName = keyof typeof METHODS;
export type MethodParams<M extends MethodName> = z.infer<(typeof METHODS)[M]["params"]>;
export type MethodResult<M extends MethodName> = z.infer<(typeof METHODS)[M]["result"]>;

/** The handshake: the first two requests on every connection, before any METHODS entry. */
export const HelloParamsSchema = z.strictObject({
  protocolVersion: z.string().min(1).max(16),
  client: z.strictObject({ name: z.string().min(1).max(64), version: z.string().min(1).max(32) }),
  clientNonce: z.string().regex(NONCE_PATTERN),
});
export const HelloResultSchema = z.strictObject({
  protocolVersion: z.string(),
  daemonVersion: z.string(),
  serverNonce: z.string().regex(NONCE_PATTERN),
  serverProof: z.string().regex(NONCE_PATTERN),
});
export const AuthenticateParamsSchema = z.strictObject({ clientProof: z.string().regex(NONCE_PATTERN) });
export const AuthenticateResultSchema = z.strictObject({ ok: z.literal(true) });
