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

export const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

export interface HashSplitRule<T> {
  readonly prefix: string; // part of the hashed string
  readonly id: (item: T) => string;
  readonly stratum: (item: T) => string;
}

/**
 * Inside each stratum, items are ordered by sha256(prefix + id), the first floor(n / 2) are `dev`
 * and the rest `test`. It does not depend on the input order; input order is kept in both halves.
 */
export function splitByHash<T>(items: readonly T[], rule: HashSplitRule<T>): { readonly dev: readonly T[]; readonly test: readonly T[] } {
  const hashes = new Map(items.map((item) => [rule.id(item), sha256Hex(rule.prefix + rule.id(item))] as const));
  const byHash = (a: T, b: T): number => (hashes.get(rule.id(a))! < hashes.get(rule.id(b))! ? -1 : 1);
  const devIds = new Set(
    [...new Set(items.map(rule.stratum))].flatMap((stratum) => {
      const group = items.filter((item) => rule.stratum(item) === stratum).sort(byHash);
      return group.slice(0, Math.floor(group.length / 2)).map(rule.id);
    }),
  );
  return {
    dev: items.filter((item) => devIds.has(rule.id(item))),
    test: items.filter((item) => !devIds.has(rule.id(item))),
  };
}

/**
 * The queries' dev/test split, stratified by question type. Adding a query leaves other types
 * alone and can move one query of its own type across.
 */
export function splitQueries<Q extends Splittable>(queries: readonly Q[]): { readonly dev: readonly Q[]; readonly test: readonly Q[] } {
  return splitByHash(queries, {
    prefix: `facta-eval-split/${SPLIT_VERSION}:`,
    id: (q) => q.queryId,
    stratum: (q) => q.questionType,
  });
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
