import { fileURLToPath } from "node:url";
import { z } from "zod";
import { splitByHash } from "../split.ts";

export const PAIRS_FILE = "similarity-pairs.v1.jsonl";
export const PAIRS_PATH = fileURLToPath(new URL(`../../data/${PAIRS_FILE}`, import.meta.url));
export const PAIR_LABELS = ["duplicate", "conflict", "related", "unrelated"] as const;

const pairSchema = z.strictObject({
  id: z.string().regex(/^p\d{4}$/),
  a: z.string().min(1).max(4096),
  b: z.string().min(1).max(4096),
  label: z.enum(PAIR_LABELS),
});

export type Pair = z.infer<typeof pairSchema>;
export type PairLabel = Pair["label"];

/** One JSON pair per line; a bad line is an error that names it. */
export function parsePairs(jsonl: string): Pair[] {
  return jsonl
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
      try {
        return pairSchema.parse(JSON.parse(line));
      } catch (error) {
        throw new Error(`similarity pairs: line ${i + 1} is not a valid pair`, { cause: error });
      }
    });
}

/** The query split's hash rule under its own prefix, stratified by label. */
export function splitPairs(pairs: readonly Pair[]): { readonly dev: readonly Pair[]; readonly test: readonly Pair[] } {
  return splitByHash(pairs, { prefix: "facta-pairs-split/v1:", id: (p) => p.id, stratum: (p) => p.label });
}
