import { performance } from "node:perf_hooks";
import {
  EMBED_WARMUP,
  QUERY_EMBED_P95_BUDGET_MS,
  SEARCH_K,
  SEARCH_RANK_P95_BUDGET_MS,
  SEARCH_ROUNDS,
  SEARCH_WARMUP,
} from "./budgets.ts";
import type { BenchCorpus } from "./corpus.ts";
import { summarizeLatencies, type LatencyStats } from "./percentile.ts";
import type { BenchBackend, BenchEmbedder } from "./types.ts";

export interface Clock {
  now(): number;
}

export interface SearchResult extends LatencyStats {
  readonly backend: string;
  readonly k: number;
  readonly warmup: number;
  readonly loadMs: number;
  readonly attempts: readonly LatencyStats[]; // every run of the timing loop; the last one is judged
}

export interface EmbedResult extends LatencyStats {
  readonly embedder: string;
  readonly warmup: number;
  readonly attempts: readonly LatencyStats[];
}

/** The harness caught a backend or embedder returning something invalid. Not a latency failure. */
export class BenchHarnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BenchHarnessError";
  }
}

const defaultClock: Clock = performance;

function checkSearchResult(ids: readonly string[], known: ReadonlySet<string>, k: number): void {
  if (ids.length === 0) throw new BenchHarnessError("backend returned no ids for a query");
  if (ids.length > k) throw new BenchHarnessError(`backend returned ${ids.length} ids, more than k=${k}`);
  if (new Set(ids).size !== ids.length) throw new BenchHarnessError("backend returned duplicate ids");
  for (const id of ids) {
    if (!known.has(id)) throw new BenchHarnessError(`backend returned unknown id ${id}`);
  }
}

/** Runs the timing loop, and again while p95 is over budget, up to `retries` more times. */
async function attempt(budgetMs: number, retries: number, run: () => Promise<LatencyStats>) {
  const attempts = [await run()];
  while (attempts.length <= retries && !(attempts.at(-1)!.p95Ms < budgetMs)) attempts.push(await run());
  return { ...attempts.at(-1)!, attempts };
}

/** Only the searchAndRank call is inside the timed region; results are checked after timing. */
async function timeSearch(backend: BenchBackend, corpus: BenchCorpus, clock: Clock, known: ReadonlySet<string>): Promise<LatencyStats> {
  const samples: number[] = [];
  const results: (readonly string[])[] = [];
  for (let round = 0; round < SEARCH_ROUNDS; round++) {
    for (const query of corpus.searchQueries) {
      const t0 = clock.now();
      const ids = await backend.searchAndRank(query, SEARCH_K);
      const t1 = clock.now();
      samples.push(t1 - t0);
      results.push(ids);
    }
  }
  for (const ids of results) checkSearchResult(ids, known, SEARCH_K);
  return summarizeLatencies(samples);
}

export async function benchSearch(
  backend: BenchBackend,
  corpus: BenchCorpus,
  clock: Clock = defaultClock,
  retries = 0,
): Promise<SearchResult> {
  try {
    const loadStart = clock.now();
    await backend.load(corpus.memories);
    const loadMs = clock.now() - loadStart;

    for (let i = 0; i < SEARCH_WARMUP; i++) {
      await backend.searchAndRank(corpus.searchQueries[i % corpus.searchQueries.length]!, SEARCH_K);
    }
    const known = new Set(corpus.memories.map((m) => m.id));
    const timed = await attempt(SEARCH_RANK_P95_BUDGET_MS, retries, () => timeSearch(backend, corpus, clock, known));
    return { ...timed, backend: backend.name, k: SEARCH_K, warmup: SEARCH_WARMUP, loadMs };
  } finally {
    await backend.close();
  }
}

/** Each text is embedded alone with embed([text]); only that call is timed. */
async function timeEmbed(embedder: BenchEmbedder, corpus: BenchCorpus, clock: Clock): Promise<LatencyStats> {
  const samples: number[] = [];
  const outputs: (readonly Float32Array[])[] = [];
  for (const text of corpus.embedTexts) {
    const t0 = clock.now();
    const vectors = await embedder.embed([text]);
    const t1 = clock.now();
    samples.push(t1 - t0);
    outputs.push(vectors);
  }
  for (const vectors of outputs) {
    if (vectors.length !== 1 || vectors[0]?.length !== embedder.dims) {
      throw new BenchHarnessError(`embedder must return one vector of ${embedder.dims} dims`);
    }
  }
  return summarizeLatencies(samples);
}

export async function benchEmbed(
  embedder: BenchEmbedder,
  corpus: BenchCorpus,
  clock: Clock = defaultClock,
  retries = 0,
): Promise<EmbedResult> {
  try {
    for (let i = 0; i < EMBED_WARMUP; i++) {
      await embedder.embed([corpus.embedTexts[i % corpus.embedTexts.length]!]);
    }
    const timed = await attempt(QUERY_EMBED_P95_BUDGET_MS, retries, () => timeEmbed(embedder, corpus, clock));
    return { ...timed, embedder: embedder.name, warmup: EMBED_WARMUP };
  } finally {
    await embedder.close();
  }
}

/**
 * Creates both parts and runs the two benches one after the other. Each bench closes its own part;
 * this also closes the other one when a factory or the search bench throws.
 */
export async function runBenches(
  createBackend: () => Promise<BenchBackend>,
  createEmbedder: () => Promise<BenchEmbedder>,
  corpus: BenchCorpus,
  clock: Clock = defaultClock,
  retries = 0,
): Promise<{ readonly search: SearchResult; readonly embed: EmbedResult }> {
  const backend = await createBackend();
  let embedder: BenchEmbedder;
  try {
    embedder = await createEmbedder();
  } catch (error) {
    await backend.close();
    throw error;
  }
  let embedderHandedOver = false;
  try {
    const search = await benchSearch(backend, corpus, clock, retries);
    embedderHandedOver = true;
    return { search, embed: await benchEmbed(embedder, corpus, clock, retries) };
  } finally {
    if (!embedderHandedOver) await embedder.close();
  }
}
