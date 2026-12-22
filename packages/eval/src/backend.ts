export interface EvalMemory {
  readonly evalId: string; // "<sessionId>#<turnIndex>"
  readonly text: string;
  readonly scope: string; // "global" for LongMemEval
  readonly createdAt: string; // ISO 8601 UTC
}

/** What a backend sees at search time. Never contains labels. */
export interface EvalSearchQuery {
  readonly text: string;
  readonly scopes: readonly string[];
  readonly now: string; // ISO 8601 UTC; lets recency boosts use the question's date
}

export interface EvalQuery extends EvalSearchQuery {
  readonly queryId: string;
  readonly questionType: string;
  readonly relevant: readonly string[]; // evalIds
}

export interface EvalDataset {
  readonly memories: readonly EvalMemory[];
  readonly queries: readonly EvalQuery[];
}

export interface EvalBackend {
  readonly name: string;
  /** The embedder behind the vectors, known once loaded. A baseline is only valid for one (#19). */
  readonly fingerprint?: string | undefined;
  /**
   * Eval-only bulk loader (docs/design.md:713-715): stores every memory as given, with NO dedup,
   * merge or redaction, and returns evalId -> backend id for every memory.
   */
  bulkLoad(memories: readonly EvalMemory[]): Promise<ReadonlyMap<string, string>>;
  /** Backend ids, best first, at most k. */
  search(query: EvalSearchQuery, k: number): Promise<readonly string[]>;
  close(): Promise<void>;
}
