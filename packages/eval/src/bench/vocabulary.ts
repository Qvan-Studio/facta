import { mulberry32 } from "../shared/rng.ts";

export const VOCABULARY_SIZE = 3000;

/** Made-up syllables. Words built from them are pseudo-words, never real text. */
const SYLLABLES: readonly string[] = [
  "ka", "lo", "mi", "ren", "dux", "pel", "tor", "vi", "sha", "quo", "nu", "zef",
  "bra", "ky", "mor", "tel", "gan", "wi", "fo", "xa", "dre", "pon", "lu", "sy",
];

/** Fixed seed: the vocabulary is a constant of the bench, independent of the corpus seed. */
const VOCABULARY_SEED = 0x5eed;

/** 3,000 unique pseudo-words of 2-4 syllables, in a fixed order. Pure and deterministic. */
export function makeVocabulary(): readonly string[] {
  const next = mulberry32(VOCABULARY_SEED);
  const words = new Set<string>();
  while (words.size < VOCABULARY_SIZE) {
    const syllableCount = 2 + Math.floor(next() * 3);
    let word = "";
    for (let i = 0; i < syllableCount; i++) {
      word += SYLLABLES[Math.floor(next() * SYLLABLES.length)];
    }
    words.add(word);
  }
  return [...words];
}
