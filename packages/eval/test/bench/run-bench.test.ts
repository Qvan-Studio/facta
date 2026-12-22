import { describe, expect, it } from "vitest";
import { BENCH_NOW, EMBED_WARMUP, SEARCH_ROUNDS, SEARCH_WARMUP } from "../../src/bench/budgets.ts";
import { generateCorpus } from "../../src/bench/corpus.ts";
import { BenchHarnessError, benchEmbed, benchSearch } from "../../src/bench/run-bench.ts";
import type { BenchBackend, BenchEmbedder } from "../../src/bench/types.ts";

const corpus = generateCorpus({ size: 30, seed: 3, dims: 4, now: BENCH_NOW });
const firstId = corpus.memories[0]?.id as string;

function fakeClock() {
  let t = 0;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

function scriptedBackend(clock: ReturnType<typeof fakeClock>, durationOf: (call: number) => number, ids: (call: number) => readonly string[] = () => [firstId]) {
  const state = { calls: 0, closed: 0 };
  const backend: BenchBackend = {
    name: "fake",
    load: async () => clock.advance(5),
    searchAndRank: async () => {
      const call = state.calls++;
      clock.advance(durationOf(call));
      return ids(call);
    },
    close: async () => void state.closed++,
  };
  return { backend, state };
}

describe("benchSearch", () => {
  it("times each call alone and leaves warmup out of the samples", async () => {
    const clock = fakeClock();
    // Warmup calls cost 1000 ms; timed call n costs (n % 200) + 1 ms, so each of 1..200 appears 3 times.
    const { backend, state } = scriptedBackend(clock, (c) => (c < SEARCH_WARMUP ? 1000 : ((c - SEARCH_WARMUP) % 200) + 1));
    const result = await benchSearch(backend, corpus, clock);
    expect(state.calls).toBe(SEARCH_WARMUP + SEARCH_ROUNDS * corpus.searchQueries.length);
    expect(result.samples).toBe(SEARCH_ROUNDS * corpus.searchQueries.length);
    expect(result.p95Ms).toBe(190);
    expect(result.maxMs).toBe(200);
    expect(result.loadMs).toBe(5);
    expect(result.backend).toBe("fake");
    expect(state.closed).toBe(1);
  });

  it("throws BenchHarnessError for an unknown id, and still closes", async () => {
    const { backend, state } = scriptedBackend(fakeClock(), () => 1, () => ["nope"]);
    await expect(benchSearch(backend, corpus, fakeClock())).rejects.toBeInstanceOf(BenchHarnessError);
    expect(state.closed).toBe(1);
  });

  it("throws BenchHarnessError for duplicate ids", async () => {
    const { backend } = scriptedBackend(fakeClock(), () => 1, () => [firstId, firstId]);
    await expect(benchSearch(backend, corpus, fakeClock())).rejects.toBeInstanceOf(BenchHarnessError);
  });

  it("throws BenchHarnessError for more than k ids", async () => {
    const ids = corpus.memories.slice(0, 11).map((m) => m.id);
    const { backend } = scriptedBackend(fakeClock(), () => 1, () => ids);
    await expect(benchSearch(backend, corpus, fakeClock())).rejects.toBeInstanceOf(BenchHarnessError);
  });

  it("closes the backend when searching throws", async () => {
    const state = { closed: 0 };
    const backend: BenchBackend = {
      name: "boom",
      load: async () => {},
      searchAndRank: async () => {
        throw new Error("boom");
      },
      close: async () => void state.closed++,
    };
    await expect(benchSearch(backend, corpus, fakeClock())).rejects.toThrow("boom");
    expect(state.closed).toBe(1);
  });
});

describe("benchEmbed", () => {
  function scriptedEmbedder(clock: ReturnType<typeof fakeClock>, dims: number, durationOf: (call: number) => number) {
    const state = { calls: 0, closed: 0, batches: [] as number[] };
    const embedder: BenchEmbedder = {
      name: "fake-embedder",
      dims: 4,
      embed: async (texts) => {
        clock.advance(durationOf(state.calls++));
        state.batches.push(texts.length);
        return texts.map(() => new Float32Array(dims));
      },
      close: async () => void state.closed++,
    };
    return { embedder, state };
  }

  it("embeds one text per call, skips warmup, and reports exact percentiles", async () => {
    const clock = fakeClock();
    const { embedder, state } = scriptedEmbedder(clock, 4, (c) => (c < EMBED_WARMUP ? 9999 : c - EMBED_WARMUP + 1));
    const result = await benchEmbed(embedder, corpus, clock);
    expect(state.calls).toBe(EMBED_WARMUP + corpus.embedTexts.length);
    expect(state.batches.every((n) => n === 1)).toBe(true);
    expect(result.samples).toBe(100);
    expect(result.p95Ms).toBe(95);
    expect(result.maxMs).toBe(100);
    expect(state.closed).toBe(1);
  });

  it("throws BenchHarnessError when the vector length is not dims, and closes", async () => {
    const { embedder, state } = scriptedEmbedder(fakeClock(), 3, () => 1);
    await expect(benchEmbed(embedder, corpus, fakeClock())).rejects.toBeInstanceOf(BenchHarnessError);
    expect(state.closed).toBe(1);
  });
});
