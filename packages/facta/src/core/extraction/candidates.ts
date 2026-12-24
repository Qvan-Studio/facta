import { normalizeTags } from "../dedup.ts";
import type { MemoryKind, MemoryScope } from "../op/types.ts";
import type { CandidateFact } from "../ports/extractor.ts";
import { REDACTION_PREFIX, redactSecrets } from "../redact.ts";

/*
 * The last gate between a model's answer and the memory service: redact again (the model may
 * repeat or invent a credential), map scopes, and bound how much one job can save. Pure.
 */

export const MAX_FACTS_PER_JOB = 20;
const MIN_FACT_CHARS = 12;
const LONE_SURROGATE = /\p{Surrogate}/u;

export interface FactToRemember {
  readonly text: string;
  readonly scope: MemoryScope;
  readonly kind: MemoryKind;
  readonly tags: readonly string[];
}

/** True when nothing but markers and punctuation is left. */
function onlyMarkers(text: string): boolean {
  const rest = text.split(REDACTION_PREFIX).map((part, i) => (i === 0 ? part : part.slice(part.indexOf("]") + 1)));
  return !/[\p{L}\p{N}]/u.test(rest.join(""));
}

function finalize(candidate: CandidateFact, repoScope: MemoryScope): FactToRemember | null {
  const text = redactSecrets(candidate.text).text.trim();
  if (text.length < MIN_FACT_CHARS || onlyMarkers(text) || LONE_SURROGATE.test(text)) return null;
  const tags = normalizeTags(candidate.tags.map((tag) => redactSecrets(tag).text)).tags;
  return { text, kind: candidate.kind, tags, scope: candidate.scope === "global" ? "global" : repoScope };
}

const dedupKey = (text: string): string => text.toLowerCase().replace(/\s+/g, " ");

export function finalizeCandidates(candidates: readonly CandidateFact[], repoScope: MemoryScope): readonly FactToRemember[] {
  const byText = new Map<string, FactToRemember>();
  for (const candidate of candidates) {
    const fact = finalize(candidate, repoScope);
    if (fact === null) continue;
    const key = dedupKey(fact.text);
    if (!byText.has(key)) byText.set(key, fact);
  }
  return [...byText.values()].slice(0, MAX_FACTS_PER_JOB);
}
