import { createHash } from "node:crypto";
import { mulberry32 } from "../shared/rng.ts";
import { makeVocabulary } from "./vocabulary.ts";
import type { BenchMemory, BenchQuery } from "./types.ts";

export interface CorpusOptions {
  size: number;
  seed: number;
  dims: number;
  now: string;
}

export interface BenchCorpus {
  readonly memories: readonly BenchMemory[];
  readonly searchQueries: readonly BenchQuery[];
  readonly embedTexts: readonly string[];
  /** Over memories, queries and embed texts, in that order; little-endian float32 vectors. */
  readonly sha256: string;
}

const CLUSTERS = 50;
const GLOBAL_SHARE = 0.3;
const PINNED_SHARE = 0.02;
const REPO_SCOPES = 20;
const DAY_SECONDS = 86_400;
const HISTORY_DAYS = 365;
const MEMORY_WORDS = { min: 8, max: 40 } as const;
const QUERY_WORDS = { min: 3, max: 6 } as const;
const EMBED_WORDS = { min: 5, max: 30 } as const;
const EMBED_TEXT_COUNT = 100;
const SEARCH_QUERIES = 200;
const MEMORY_NOISE = 0.5;
const QUERY_NOISE = 0.3;

type Next = () => number;

interface Words {
  readonly list: readonly string[];
  /** Cumulative Zipf weights (1 / (rank + 1)), ascending; last entry is the total. */
  readonly cumulative: Float64Array;
}

function makeWords(): Words {
  const list = makeVocabulary();
  const cumulative = new Float64Array(list.length);
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    total += 1 / (i + 1);
    cumulative[i] = total;
  }
  return { list, cumulative };
}

function intIn(next: Next, min: number, max: number): number {
  return min + Math.floor(next() * (max - min + 1));
}

function pickWord(next: Next, words: Words): string {
  const target = next() * (words.cumulative[words.cumulative.length - 1] as number);
  let lo = 0;
  let hi = words.cumulative.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((words.cumulative[mid] as number) < target) lo = mid + 1;
    else hi = mid;
  }
  return words.list[lo] as string;
}

function makeText(next: Next, words: Words, range: { min: number; max: number }): string {
  const count = intIn(next, range.min, range.max);
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(pickWord(next, words));
  return out.join(" ");
}

/** Irwin-Hall approximation of a standard normal: only + and -, so it is exact on every platform. */
function gaussian(next: Next): number {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += next();
  return sum - 6;
}

function noiseVector(next: Next, dims: number): Float64Array {
  const v = new Float64Array(dims);
  for (let i = 0; i < dims; i++) v[i] = Math.fround(gaussian(next));
  return v;
}

function normalize(v: Float64Array): Float32Array {
  let sumSquares = 0;
  for (let i = 0; i < v.length; i++) sumSquares += (v[i] as number) * (v[i] as number);
  const norm = Math.sqrt(sumSquares);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = Math.fround((v[i] as number) / norm);
  return out;
}

function perturb(base: ArrayLike<number>, noise: Float64Array, weight: number): Float64Array {
  const out = new Float64Array(base.length);
  for (let i = 0; i < base.length; i++) {
    out[i] = (base[i] as number) + weight * (noise[i] as number);
  }
  return out;
}

function makeMemory(next: Next, words: Words, centres: readonly Float64Array[], i: number, o: CorpusOptions): BenchMemory {
  const text = makeText(next, words, MEMORY_WORDS);
  const scope =
    next() < GLOBAL_SHARE
      ? "global"
      : `repo:acme/project-${String(Math.floor(next() * REPO_SCOPES)).padStart(2, "0")}`;
  const pinned = next() < PINNED_SHARE;
  const ageSeconds = Math.floor(next() * HISTORY_DAYS * DAY_SECONDS);
  const createdAt = new Date(Date.parse(o.now) - ageSeconds * 1000).toISOString();
  const centre = centres[Math.floor(next() * CLUSTERS)] as Float64Array;
  const vector = normalize(perturb(centre, noiseVector(next, o.dims), MEMORY_NOISE));
  return { id: `bench-${String(i).padStart(5, "0")}`, text, scope, pinned, createdAt, vector };
}

function makeQuery(next: Next, memories: readonly BenchMemory[], o: CorpusOptions): BenchQuery {
  const source = memories[Math.floor(next() * memories.length)] as BenchMemory;
  const pool = source.text.split(" ");
  const want = Math.min(pool.length, intIn(next, QUERY_WORDS.min, QUERY_WORDS.max));
  const picked: string[] = [];
  for (let i = 0; i < want; i++) {
    const j = i + Math.floor(next() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j] as string, pool[i] as string];
    picked.push(pool[i] as string);
  }
  // Noise is scaled by 1/sqrt(dims) so it is 0.3 of the unit-norm source vector, not of one coordinate.
  const weight = QUERY_NOISE / Math.sqrt(o.dims);
  const vector = normalize(perturb(source.vector, noiseVector(next, o.dims), weight));
  const scopes = source.scope === "global" ? ["global"] : [source.scope, "global"];
  return { text: picked.join(" "), vector, scopes, now: o.now };
}

function hashCorpus(memories: readonly BenchMemory[], queries: readonly BenchQuery[], texts: readonly string[]): string {
  const hash = createHash("sha256");
  const writeVector = (v: Float32Array) => {
    const view = new DataView(new ArrayBuffer(v.length * 4));
    for (let i = 0; i < v.length; i++) view.setFloat32(i * 4, v[i] as number, true);
    hash.update(new Uint8Array(view.buffer));
  };
  for (const m of memories) {
    hash.update(`${m.id}\n${m.scope}\n${m.pinned}\n${m.createdAt}\n${m.text}\n`);
    writeVector(m.vector);
  }
  for (const q of queries) {
    hash.update(`${q.text}\n${q.scopes.join(",")}\n${q.now}\n`);
    writeVector(q.vector);
  }
  for (const t of texts) hash.update(`${t}\n`);
  return hash.digest("hex");
}

/** Pure and deterministic: one mulberry32 stream, consumed in a fixed order, no clock, no Math.random. */
export function generateCorpus(options: CorpusOptions): BenchCorpus {
  const next = mulberry32(options.seed);
  const words = makeWords();
  const centres = Array.from({ length: CLUSTERS }, () => noiseVector(next, options.dims));
  const memories = Array.from({ length: options.size }, (_, i) => makeMemory(next, words, centres, i, options));
  const searchQueries = Array.from({ length: SEARCH_QUERIES }, () => makeQuery(next, memories, options));
  const embedTexts = Array.from({ length: EMBED_TEXT_COUNT }, () => makeText(next, words, EMBED_WORDS));
  return { memories, searchQueries, embedTexts, sha256: hashCorpus(memories, searchQueries, embedTexts) };
}
