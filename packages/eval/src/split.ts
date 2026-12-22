import { createHash } from "node:crypto";
import type { EvalDataset } from "./backend.ts";

/** Part of the hashed string: changing the rule means a new version. */
export const SPLIT_VERSION = "v1";

export interface SplitMeta {
  readonly version: string;
  readonly name: "dev" | "test";
  readonly queries: number;
  readonly idsSha256: string; // SHA-256 of the sorted query ids joined by "\n"
}

interface Splittable {
  readonly queryId: string;
  readonly questionType: string;
}

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * Deterministic dev/test split, stratified by question type: inside each type, queries are ordered
 * by a hash of their id, the first floor(n / 2) are `dev` and the rest `test`. It does not depend
 * on the input order. Adding a query leaves other types alone and can move one query of its own
 * type across. Input order is kept in both halves.
 */
export function splitQueries<Q extends Splittable>(queries: readonly Q[]): { readonly dev: readonly Q[]; readonly test: readonly Q[] } {
  const hashes = new Map(queries.map((q) => [q.queryId, sha256Hex(`facta-eval-split/${SPLIT_VERSION}:${q.queryId}`)] as const));
  const byHash = (a: Q, b: Q): number => (hashes.get(a.queryId)! < hashes.get(b.queryId)! ? -1 : 1);
  const devIds = new Set(
    [...new Set(queries.map((q) => q.questionType))].flatMap((type) => {
      const group = queries.filter((q) => q.questionType === type).sort(byHash);
      return group.slice(0, Math.floor(group.length / 2)).map((q) => q.queryId);
    }),
  );
  return {
    dev: queries.filter((q) => devIds.has(q.queryId)),
    test: queries.filter((q) => !devIds.has(q.queryId)),
  };
}

/** `all` (the whole dataset, no split recorded), or one half with what to put in the report. */
export function selectSplit(dataset: EvalDataset, name: string): { readonly dataset: EvalDataset; readonly split?: SplitMeta } {
  if (name === "all") return { dataset };
  if (name !== "dev" && name !== "test") throw new Error(`--split must be dev, test or all, got ${JSON.stringify(name)}`);
  const queries = splitQueries(dataset.queries)[name];
  const idsSha256 = sha256Hex(queries.map((q) => q.queryId).sort().join("\n"));
  return {
    dataset: { memories: dataset.memories, queries },
    split: { version: SPLIT_VERSION, name, queries: queries.length, idsSha256 },
  };
}
