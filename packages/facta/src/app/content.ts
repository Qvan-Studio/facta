import { redactSecrets, type Redaction } from "../core/redact.ts";
import { memoryContentSchema } from "../core/op/schemas.ts";
import type { IncomingAttributes } from "../core/dedup.ts";
import type { MemoryContent, MemoryKind, MemoryOrigin, MemoryScope, MemorySource } from "../core/op/types.ts";
import type { CallContext } from "./deps.ts";
import { InvalidInputError } from "./errors.ts";
import { MAX_MEMORY_TEXT_UNITS } from "./limits.ts";

export const memoryTextSchema = memoryContentSchema.shape.text;
export const memoryKindSchema = memoryContentSchema.shape.kind;

export interface PreparedText {
  readonly text: string;
  readonly redactions: readonly Redaction[];
}

/**
 * Redaction runs before embedding and before any op exists, so the vector is computed from the
 * stored text. The length check follows it: a marker can be longer than the secret it replaces.
 */
export function prepareText(raw: string): PreparedText {
  const { text, redactions } = redactSecrets(raw);
  if (!memoryTextSchema.safeParse(text).success) {
    throw new InvalidInputError("text", `Text must be 1 to ${MAX_MEMORY_TEXT_UNITS} well-formed UTF-16 code units after redaction`);
  }
  return { text, redactions };
}

export function originOf(call: CallContext): MemoryOrigin {
  return call.sessionId === undefined ? { agent: call.agent } : { agent: call.agent, sessionId: call.sessionId };
}

export interface ContentParts {
  readonly text: string;
  readonly scope: MemoryScope;
  readonly kind: MemoryKind;
  readonly tags: readonly string[];
}

export function makeContent(call: CallContext, parts: ContentParts): MemoryContent {
  return { ...parts, origin: originOf(call) };
}

/** The caller's attributes for mergeAttributes; an unset kind stays absent (exactOptionalPropertyTypes). */
export function incomingAttributes(input: {
  readonly kind?: MemoryKind | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly source: MemorySource;
}): IncomingAttributes {
  return {
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    tags: input.tags ?? [],
    source: input.source,
  };
}
