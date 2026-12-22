import type { MemoryId } from "../core/op/ids.ts";
import type { MemoryScope } from "../core/op/types.ts";
import type { StoreCandidate, UsageStats } from "../core/ports/index.ts";
import { rankCandidates, toCandidate, type Candidate, type RankedCandidate, type RankOptions } from "../core/ranking/index.ts";
import type { AppDeps } from "./deps.ts";
import { tryEmbedOne } from "./embed.ts";
import { RECALL_CANDIDATE_POOL } from "./limits.ts";

/*
 * The read-only half of recall, so recall, the eval and the bench share one path. It writes
 * nothing: no Touch and no usage, so one query never changes the ranking of the next.
 */

export interface SearchRankedInput {
  readonly text: string;
  readonly vector?: Float32Array | null; // undefined: embed `text`; null: keyword only
  readonly scopes: readonly MemoryScope[];
  readonly currentScope: MemoryScope | null;
  readonly limit: number;
  readonly now: number; // ms; recall passes clock.wallMs()
  readonly weights?: RankOptions["weights"]; // tuning only, as are the two below
  readonly recency?: RankOptions["recency"];
  readonly minVectorSimilarity?: RankOptions["minVectorSimilarity"];
}

export type SearchDeps = Pick<AppDeps, "store" | "embedder">;

export interface SearchFlags {
  readonly keywordOnly: boolean; // there was no vector: the embedder failed, or `vector: null`
  readonly usageUnreadable: boolean; // every hit was ranked as never used
}

export interface CollectedCandidates extends SearchFlags {
  readonly candidates: readonly Candidate[];
}
export interface RankedSearch extends SearchFlags {
  readonly ranked: readonly RankedCandidate[];
}

type UsageMap = ReadonlyMap<MemoryId, UsageStats>;

/** Device-local usage is best effort: without it every hit ranks as never used. */
async function readUsage(deps: SearchDeps, hits: readonly StoreCandidate[]): Promise<{ usage: UsageMap; failed: boolean }> {
  if (hits.length === 0) return { usage: new Map(), failed: false };
  try {
    return { usage: await deps.store.usage.usage(hits.map((hit) => hit.id)), failed: false };
  } catch {
    return { usage: new Map(), failed: true };
  }
}

/** embed query -> hybrid search -> usage join. A failing embedder gives keyword results. */
export async function collectCandidates(
  deps: SearchDeps,
  input: Pick<SearchRankedInput, "text" | "vector" | "scopes">,
): Promise<CollectedCandidates> {
  const vector = input.vector === undefined ? await tryEmbedOne(deps.embedder, input.text) : input.vector;
  const hits = await deps.store.memories.hybridSearch({
    text: input.text,
    vector: vector === null ? null : { vector, fingerprint: deps.embedder.fingerprint },
    scopes: input.scopes,
    k: RECALL_CANDIDATE_POOL,
  });
  const { usage, failed } = await readUsage(deps, hits);
  const candidates = hits.map((hit) => toCandidate(hit, usage.get(hit.id)));
  return { candidates, keywordOnly: vector === null, usageUnreadable: failed };
}

export async function searchRanked(deps: SearchDeps, input: SearchRankedInput): Promise<RankedSearch> {
  const { candidates, keywordOnly, usageUnreadable } = await collectCandidates(deps, input);
  const { now, currentScope, limit, weights, recency, minVectorSimilarity } = input;
  const ranked = rankCandidates(candidates, {
    now,
    currentScope,
    limit,
    ...(weights === undefined ? {} : { weights }),
    ...(recency === undefined ? {} : { recency }),
    ...(minVectorSimilarity === undefined ? {} : { minVectorSimilarity }),
  });
  return { ranked, keywordOnly, usageUnreadable };
}
