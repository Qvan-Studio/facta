import { z } from "zod";
import type { HlcString } from "../hlc.ts";
import { isUuidV7, type DeviceId, type OpId } from "./ids.ts";
import type { MemoryContent, Op, Structure } from "./types.ts";

/*
 * Schemas for the two sealed parts of an op. They are deliberately NOT annotated with the
 * hand-written types: the inferred types are compared with them in test/core/op/schemas.test.ts,
 * which only means something while the two are independent definitions.
 */

const MAX_EPOCH_MS = 8.64e15; // the largest instant a JS Date can hold
const MAX_FORGET_VERSIONS = 4096;
const MAX_WRAPPED_KEYS = 64;
const MAX_TAGS = 16;
const MAX_TEXT_LENGTH = 4096;
const TAG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const LONE_SURROGATE = /\p{Surrogate}/u; // with the u flag, a valid pair is one code point and does not match
// repo:<seg>/<seg>[/<seg>…]: 2..20 segments of 1..100 characters (GitLab subgroups, Azure DevOps
// projects), at most 300 characters after "repo:". Segments cannot contain "/", so this is linear.
const SCOPE_PATTERN = /^repo:[A-Za-z0-9_.-]{1,100}(?:\/[A-Za-z0-9_.-]{1,100}){1,19}$/;
const MAX_SCOPE_PATH_LENGTH = 300;

export const opIdSchema = z.string().refine(isUuidV7, "not a lowercase UUIDv7");
export const deviceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const hlcStringSchema = z.string().regex(/^[0-9a-z]{9}-[0-9a-z]{4}$/);
/** base64url without padding. The spec sets no length for keys and wrapped keys, so none here. */
const base64urlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);
export const memoryScopeSchema = z
  .union([z.literal("global"), z.templateLiteral(["repo:", z.string(), "/", z.string()])])
  .refine(
    (scope) =>
      scope === "global" || (SCOPE_PATTERN.test(scope) && scope.length - "repo:".length <= MAX_SCOPE_PATH_LENGTH),
    "malformed scope",
  );
export const tagSchema = z.string().regex(TAG_PATTERN);

/** Free text of 1..max UTF-16 code units. Lone surrogates are rejected because canonical JSON
 *  (RFC 8785) cannot encode them: the op would be stored locally and could never be synced.
 *  Searches for one rather than matching the whole string, which overflows the regex stack on
 *  huge input (zod still runs this check when `max` has failed). */
function freeText(max: number) {
  return z.string().min(1).max(max).refine((s) => !LONE_SURROGATE.test(s), "contains a lone surrogate");
}

const epochMsSchema = z.number().int().min(0).max(MAX_EPOCH_MS);
const sourceSchema = z.enum(["manual", "agent", "extracted"]);

function isUnique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

/** Tags are strictly ascending by UTF-16 code unit: sorted and unique, so one op has one encoding. */
function isStrictlyAscending(values: readonly string[]): boolean {
  return values.every((value, i) => i === 0 || (values[i - 1] as string) < value);
}

const memoryOriginSchema = z.strictObject({
  agent: z.exactOptional(freeText(64)),
  sessionId: z.exactOptional(freeText(128)),
});

export const MemoryKindSchema = z.enum(["fact", "preference", "convention", "decision", "gotcha"]);

export const memoryContentSchema = z.strictObject({
  text: freeText(MAX_TEXT_LENGTH),
  scope: memoryScopeSchema,
  kind: MemoryKindSchema,
  tags: z
    .array(tagSchema)
    .max(MAX_TAGS)
    .refine(isStrictlyAscending, "tags must be unique and sorted")
    .readonly(),
  origin: z.exactOptional(memoryOriginSchema),
});

const wrappedKeySchema = z.strictObject({ recipient: deviceIdSchema, wrapped: base64urlSchema });

export const structureSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("remember/v1"), createdAt: epochMsSchema, source: sourceSchema }),
  z.strictObject({
    type: z.literal("revise/v1"),
    prev: opIdSchema,
    createdAt: epochMsSchema,
    source: sourceSchema,
  }),
  z.strictObject({ type: z.literal("supersede/v1"), old: opIdSchema, new: opIdSchema }),
  z.strictObject({
    type: z.literal("forget/v1"),
    target: opIdSchema,
    versions: z
      .array(opIdSchema)
      .min(1)
      .max(MAX_FORGET_VERSIONS)
      .refine(isUnique, "versions must be unique")
      .readonly(),
  }),
  z.strictObject({ type: z.literal("pin/v1"), chain: opIdSchema, value: z.boolean() }),
  z.strictObject({ type: z.literal("touch/v1"), chain: opIdSchema, kind: z.enum(["used", "surfaced"]) }),
  z.strictObject({ type: z.literal("expire/v1"), chain: opIdSchema, cutoff: epochMsSchema }),
  z.strictObject({ type: z.literal("group-setting/v1"), key: z.literal("history"), value: z.enum(["trim", "keep"]) }),
  z.strictObject({ type: z.literal("trim/v1"), version: opIdSchema }),
  z.strictObject({
    type: z.literal("device-add/v1"),
    key: deviceIdSchema,
    kemPublicKey: base64urlSchema,
    name: freeText(64),
  }),
  z.strictObject({ type: z.literal("device-remove/v1"), key: deviceIdSchema }),
  z.strictObject({
    type: z.literal("key-epoch/v1"),
    epochId: opIdSchema,
    wrappedKeys: z
      .array(wrappedKeySchema)
      .min(1)
      .max(MAX_WRAPPED_KEYS)
      .refine((keys) => isUnique(keys.map((k) => k.recipient)), "recipients must be unique")
      .readonly(),
  }),
  z.strictObject({
    type: z.literal("recovery-rotate/v1"),
    signPublicKey: deviceIdSchema,
    kemPublicKey: base64urlSchema,
  }),
]);

const SUPPORTED_TYPES: ReadonlySet<string> = new Set(structureSchema.options.map((o) => o.shape.type.value));
const MEMORY_TYPES: ReadonlySet<string> = new Set(["remember/v1", "revise/v1"]);
const MAX_DETAIL_LENGTH = 500;

export type ParseOpPartsResult =
  | { readonly ok: true; readonly op: Op }
  | {
      readonly ok: false;
      readonly error: "unsupported-type" | "invalid-structure" | "invalid-content";
      readonly detail: string;
    };

function fail(error: "unsupported-type" | "invalid-structure" | "invalid-content", detail: string): ParseOpPartsResult {
  return { ok: false, error, detail: detail.slice(0, MAX_DETAIL_LENGTH) };
}

function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`).join("; ");
}

/** The `type` of a structure, if it is an object with an own string `type`. */
function readType(structureJson: unknown): string | undefined {
  if (typeof structureJson !== "object" || structureJson === null || Array.isArray(structureJson)) return undefined;
  if (!Object.hasOwn(structureJson, "type")) return undefined;
  const type = (structureJson as { readonly type: unknown }).type;
  return typeof type === "string" ? type : undefined;
}

/**
 * Builds an Op from the two decrypted parts. Both parts are untrusted remote data: this never
 * throws, and the returned op shares no mutable object with its inputs. `meta` comes from a
 * header that is validated elsewhere, so it is not validated here.
 */
export function parseOpParts(
  meta: {
    readonly opId: OpId;
    readonly hlc: HlcString;
    readonly deviceId: DeviceId;
    readonly signerKey?: DeviceId;
  },
  structureJson: unknown,
  contentJson: unknown, // `null` for non-memory ops and for dropped/gone content
): ParseOpPartsResult {
  const type = readType(structureJson);
  if (type === undefined) return fail("invalid-structure", "structure must be an object with a string type");
  if (!SUPPORTED_TYPES.has(type)) return fail("unsupported-type", `unsupported op type: ${type}`);

  const structure = structureSchema.safeParse(structureJson);
  if (!structure.success) return fail("invalid-structure", describeIssues(structure.error));

  let content: MemoryContent | null = null;
  if (MEMORY_TYPES.has(type) && contentJson !== null) {
    const parsed = memoryContentSchema.safeParse(contentJson);
    if (!parsed.success) return fail("invalid-content", describeIssues(parsed.error));
    content = parsed.data;
  } else if (contentJson !== null) {
    return fail("invalid-content", `content must be null for ${type}`);
  }

  const op: Op = {
    opId: meta.opId,
    hlc: meta.hlc,
    deviceId: meta.deviceId,
    ...(meta.signerKey === undefined ? {} : { signerKey: meta.signerKey }),
    structure: structure.data,
    content,
  };
  return { ok: true, op };
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** The two parts to seal. New objects: sealing never aliases the op. */
export function opToParts(op: Op): { readonly structure: Structure; readonly content: MemoryContent | null } {
  return { structure: cloneJson(op.structure), content: cloneJson(op.content) };
}
