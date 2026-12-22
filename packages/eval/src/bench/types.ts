export interface BenchMemory {
  readonly id: string; // "bench-00042"
  readonly text: string;
  readonly scope: string; // "global" | "repo:acme/project-07"
  readonly pinned: boolean;
  readonly createdAt: string; // ISO 8601 UTC
  readonly vector: Float32Array; // L2-normalized
}

export interface BenchQuery {
  readonly text: string;
  readonly vector: Float32Array; // given: the search bench never embeds
  readonly scopes: readonly string[];
  readonly now: string; // ISO 8601 UTC, fixed (BENCH_NOW)
}

export interface BenchBackend {
  readonly name: string;
  /** Loads the corpus. Timed for information only; not part of the budget. */
  load(corpus: readonly BenchMemory[]): Promise<void>;
  /** Hybrid search plus ranking, query vector given. The timed operation. Ids best first, at most k. */
  searchAndRank(query: BenchQuery, k: number): Promise<readonly string[]>;
  close(): Promise<void>;
}

export interface BenchEmbedder {
  readonly name: string;
  readonly dims: number;
  /** The timed operation is embed([oneText]): one query at a time, like per-prompt recall. */
  embed(texts: readonly string[]): Promise<readonly Float32Array[]>;
  close(): Promise<void>;
}
