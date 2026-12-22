import { createHash } from "node:crypto";
import type { EvalDataset, EvalMemory, EvalQuery } from "../backend.ts";
import { mulberry32 } from "../shared/rng.ts";
import { parseLongMemEvalDate } from "./dates.ts";
import type { RawInstance } from "./raw-schema.ts";

export const DEFAULT_SEED = 20261215;
export const TARGET_SIZE = 10_000;
export const MIN_DISTRACTOR_CHARS = 20;
export const MAX_DISTRACTOR_CHARS = 2000;
const GLOBAL_SCOPE = "global";

export interface DeriveOptions {
  seed?: number;
  targetSize?: number;
}

export interface DerivedDataset {
  readonly dataset: EvalDataset;
  readonly derivedSha256: string;
  readonly seed: number;
  readonly evidenceMemories: number;
  readonly excludedAbstention: number;
}

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isAbstention = (instance: RawInstance): boolean => instance.question_id.endsWith("_abs");

function checkShape(instance: RawInstance): void {
  const n = instance.haystack_session_ids.length;
  if (instance.haystack_dates.length !== n || instance.haystack_sessions.length !== n) {
    throw new Error(`Instance ${instance.question_id}: haystack ids, dates and sessions differ in length`);
  }
}

/** Every `has_answer` turn of a kept question becomes a memory; first occurrence of a turn id wins. */
function collectEvidence(kept: readonly RawInstance[]): Map<string, EvalMemory> {
  const memories = new Map<string, EvalMemory>();
  for (const instance of kept) {
    instance.haystack_sessions.forEach((turns, i) => {
      const sessionId = instance.haystack_session_ids[i] as string;
      const createdAt = parseLongMemEvalDate(instance.haystack_dates[i] as string);
      turns.forEach((turn, turnIndex) => {
        const evalId = `${sessionId}#${turnIndex}`;
        if (turn.has_answer !== true || memories.has(evalId)) return;
        memories.set(evalId, { evalId, text: turn.content, scope: GLOBAL_SCOPE, createdAt });
      });
    });
  }
  return memories;
}

/** Turns from non-answer sessions in a length window, deduplicated by id and then by trimmed text. */
function collectDistractors(raw: readonly RawInstance[], taken: ReadonlyMap<string, EvalMemory>): EvalMemory[] {
  const answerSessions = new Set(raw.flatMap((instance) => instance.answer_session_ids));
  const byId = new Map<string, EvalMemory>();
  for (const instance of raw) {
    instance.haystack_sessions.forEach((turns, i) => {
      const sessionId = instance.haystack_session_ids[i] as string;
      if (answerSessions.has(sessionId)) return;
      const createdAt = parseLongMemEvalDate(instance.haystack_dates[i] as string);
      turns.forEach((turn, turnIndex) => {
        const evalId = `${sessionId}#${turnIndex}`;
        const length = turn.content.trim().length;
        if (taken.has(evalId) || byId.has(evalId)) return;
        if (length < MIN_DISTRACTOR_CHARS || length > MAX_DISTRACTOR_CHARS) return;
        byId.set(evalId, { evalId, text: turn.content, scope: GLOBAL_SCOPE, createdAt });
      });
    });
  }
  const seenText = new Set<string>();
  return [...byId.values()]
    .sort((a, b) => byString(a.evalId, b.evalId))
    .filter((memory) => {
      const key = memory.text.trim();
      if (seenText.has(key)) return false;
      seenText.add(key);
      return true;
    });
}

/** Seeded Fisher-Yates over a copy; the input is left untouched. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const next = mulberry32(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function buildQueries(kept: readonly RawInstance[]): EvalQuery[] {
  return kept
    .map((instance) => {
      const relevant = instance.haystack_sessions.flatMap((turns, i) =>
        turns.flatMap((turn, turnIndex) =>
          turn.has_answer === true ? [`${instance.haystack_session_ids[i] as string}#${turnIndex}`] : [],
        ),
      );
      // A query with nothing to find would score 0 and drag the means down silently.
      if (relevant.length === 0) {
        throw new Error(`Instance ${instance.question_id}: no has_answer turn, so the query has no relevant memory`);
      }
      return {
        text: instance.question,
        scopes: [GLOBAL_SCOPE],
        now: parseLongMemEvalDate(instance.question_date),
        queryId: instance.question_id,
        questionType: instance.question_type,
        relevant: [...new Set(relevant)].sort(byString),
      };
    })
    .sort((a, b) => byString(a.queryId, b.queryId));
}

export function buildEvalDataset(raw: readonly RawInstance[], options: DeriveOptions = {}): DerivedDataset {
  const seed = options.seed ?? DEFAULT_SEED;
  const targetSize = options.targetSize ?? TARGET_SIZE;
  raw.forEach(checkShape);
  const kept = raw.filter((instance) => !isAbstention(instance));
  const evidence = collectEvidence(kept);
  const needed = targetSize - evidence.size;
  const candidates = collectDistractors(raw, evidence);
  if (needed < 0 || candidates.length < needed) {
    throw new Error(
      `Not enough distractor candidates: need ${needed}, have ${candidates.length} (target ${targetSize}, evidence ${evidence.size})`,
    );
  }
  const memories = [...evidence.values(), ...shuffled(candidates, seed).slice(0, needed)].sort((a, b) =>
    byString(a.evalId, b.evalId),
  );
  const queries = buildQueries(kept);
  const derivedSha256 = createHash("sha256").update(JSON.stringify({ memories, queries })).digest("hex");
  return {
    dataset: { memories, queries },
    derivedSha256,
    seed,
    evidenceMemories: evidence.size,
    excludedAbstention: raw.length - kept.length,
  };
}
