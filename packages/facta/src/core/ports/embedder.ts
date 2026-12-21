/*
 * The Embedder port: text in, vectors out. Model calls run outside transactions
 * (docs/design.md, "Write path"). Types only; #17 implements it, the fake lives in
 * adapters/embedder-fake.
 */
export interface Embedder {
  /** Vectors with different fingerprints never meet (docs/design.md, "Embeddings"). */
  readonly fingerprint: string;
  readonly dimensions: number;
  /** One L2-normalized vector per input, same order. Rejects on model failure. */
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}
