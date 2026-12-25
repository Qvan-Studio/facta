import { z } from "zod";
import { MemoryKindSchema } from "../../core/op/schemas.ts";
import { ExtractorError, type CandidateFact } from "../../core/ports/index.ts";

/*
 * What a model may answer, and the only way an answer becomes a CandidateFact. The answer is
 * untrusted: whatever the endpoint promises about its schema, every part is validated here.
 */

export const MAX_FACTS_PER_SLICE = 10;
const MAX_ANSWER_ITEMS = 50;

export const CandidateFactSchema = z.strictObject({
  text: z.string().trim().min(12).max(400),
  kind: MemoryKindSchema,
  scope: z.enum(["repo", "global"]),
  tags: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/)).max(5),
});

/** Items stay unknown: one bad item must not discard the rest. */
export const AnswerEnvelopeSchema = z.strictObject({ facts: z.array(z.unknown()).max(MAX_ANSWER_ITEMS) });

/** The schema the model is given. `strictObject` closes every object and requires every property,
 *  which OpenAI's strict mode needs. `$schema` is left out: it is not part of that subset. */
function extractionJsonSchema(): Readonly<Record<string, unknown>> {
  const answer = z.strictObject({ facts: z.array(CandidateFactSchema).max(MAX_FACTS_PER_SLICE) });
  const { $schema: _dialect, ...schema } = z.toJSONSchema(answer);
  return schema;
}

export const EXTRACTION_JSON_SCHEMA = extractionJsonSchema();

export interface ParsedAnswer {
  readonly facts: CandidateFact[];
  /** Items that failed validation. */
  readonly dropped: number;
  /** Set when the whole answer was unusable. */
  readonly problem?: "invalid_json" | "bad_envelope";
}

function parseJson(content: string): { readonly value: unknown } | null {
  try {
    return { value: JSON.parse(content) as unknown };
  } catch {
    return null;
  }
}

export function parseAnswer(content: string): ParsedAnswer {
  const json = parseJson(content);
  if (json === null) return { facts: [], dropped: 0, problem: "invalid_json" };
  const envelope = AnswerEnvelopeSchema.safeParse(json.value);
  if (!envelope.success) return { facts: [], dropped: 0, problem: "bad_envelope" };
  const checked = envelope.data.facts.map((item) => CandidateFactSchema.safeParse(item));
  const valid = checked.flatMap((result) => (result.success ? [result.data] : []));
  return { facts: valid.slice(0, MAX_FACTS_PER_SLICE), dropped: checked.length - valid.length };
}

/** Counts only: an adapter never hands answer text to a log. */
export type AnswerLog = (event: string, fields: Record<string, number>) => void;

/**
 * An answer that says nothing about the session: it must not pass for "no facts", which would
 * count the entries as done. Logs `event` and returns the error to throw.
 */
export function unusableAnswer(event: string, log: AnswerLog | undefined): ExtractorError {
  log?.(event, { dropped: 0 });
  return new ExtractorError("unusable_answer", 200, "the model's answer could not be used");
}

/** Throws unless the envelope is usable. A single invalid item is only dropped. */
export function factsFromAnswer(content: string, log: AnswerLog | undefined): readonly CandidateFact[] {
  const { facts, dropped, problem } = parseAnswer(content);
  if (problem !== undefined) throw unusableAnswer(problem, log);
  if (dropped > 0) log?.("invalid_items", { dropped });
  return facts;
}
