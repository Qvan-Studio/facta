import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { EvalStack, SearchRankedInput } from "@qvan-studio/facta/eval";
import { describe, expect, it, vi } from "vitest";
import type { EvalDataset } from "../../src/backend.ts";
import { createFactaBackend } from "../../src/backends/facta.ts";
import type { DatasetMeta } from "../../src/report.ts";
import { runEval } from "../../src/run.ts";
import type { OpenEvalStack } from "../../src/shared/temp-stack.ts";
import { openHashingStack } from "../support/hashing-stack.ts";

const NOW = "2023-06-01T00:00:00.000Z";
const TEXTS = [
  "The otter keeps blue pebbles in the boathouse",
  "Tuesday is pancake night at the lighthouse",
  "Our kite is called Marigold and it has a long tail",
  "The otter keeps a spare paddle under the dock",
];
const memories = TEXTS.map((text, i) => ({ evalId: `s${i}#0`, text, scope: "global", createdAt: `2023-0${i + 1}-01T00:00:00.000Z` }));
const query = (queryId: string, text: string, relevant: string) => ({
  queryId,
  text,
  questionType: "alpha",
  scopes: ["global"],
  now: NOW,
  relevant: [relevant],
});
const dataset: EvalDataset = {
  memories,
  queries: [query("q1", "where are the blue pebbles", "s0#0"), query("q2", "what is the kite called", "s2#0")],
};
const meta: DatasetMeta = {
  name: "longmemeval_s_cleaned",
  revision: "made-up",
  fileSha256: "f",
  derivedSha256: "d",
  seed: 1,
  memories: 4,
  evidenceMemories: 2,
  queries: 2,
  excludedAbstention: 0,
};

/** Records the database paths and what reaches the stack. */
function spy(patch: (stack: EvalStack) => Partial<EvalStack> = () => ({})) {
  const paths: string[] = [];
  const searches: SearchRankedInput[] = [];
  const embedded: string[] = [];
  const loaded: unknown[] = [];
  const open: OpenEvalStack = async (dbPath) => {
    paths.push(dbPath);
    const stack = await openHashingStack(dbPath);
    const spied: EvalStack = {
      ...stack,
      bulkRemember: (items) => (loaded.push(...items), stack.bulkRemember(items)),
      search: (input) => (searches.push(input), stack.search(input)),
      embed: (texts) => (embedded.push(...texts), stack.embed(texts)),
    };
    return { ...spied, ...patch(spied) };
  };
  return { open, paths, searches, embedded, loaded };
}

const tempDirGone = (dbPath: string) => !existsSync(dirname(dbPath));

describe("the facta eval backend", () => {
  it("passes the harness, with identical ranked ids on two runs", async () => {
    const first = spy();
    const run = () => runEval(createFactaBackend({}, first.open), dataset, meta, { perQuery: true });
    const [a, b] = [await run(), await run()];
    expect(a.backend.name).toBe("facta-sqlite-onnx");
    expect(a.metrics.overall).toMatchObject({ queries: 2, recallAt5: 1 });
    expect(b.perQuery).toEqual(a.perQuery);
    expect(first.paths).toHaveLength(2);
    expect(first.paths.every(tempDirGone)).toBe(true);
  });

  it("knows its embedder fingerprint once loaded, which a baseline is tied to", async () => {
    const backend = createFactaBackend({}, spy().open);
    expect(backend.fingerprint).toBeUndefined();
    await backend.bulkLoad(memories);
    expect(backend.fingerprint).toBe("test-hashing|768");
    await backend.close();
  });

  it("loads the given text, scope and date, and searches as of the question's date", async () => {
    const seen = spy();
    await runEval(createFactaBackend({}, seen.open), dataset, meta);
    expect(seen.loaded[1]).toEqual({ text: TEXTS[1], scope: "global", createdAt: Date.UTC(2023, 1, 1) });
    expect(seen.searches[0]).toEqual({
      text: dataset.queries[0]!.text,
      scopes: ["global"],
      currentScope: "global",
      limit: 10,
      now: Date.parse(NOW),
    });
    expect(seen.embedded).toEqual([]);
  });

  it("passes the ranking options on, and prefixes only the embedded text", async () => {
    const seen = spy();
    const options = { weights: { vector: 2, text: 1, k: 30 }, recency: { halfLifeDays: 7, minFactor: 0.9 } };
    const backend = createFactaBackend({ ...options, minVectorSimilarity: 0.1, queryPrefix: "find: " }, seen.open);
    await runEval(backend, dataset, meta);
    const text = dataset.queries[0]!.text;
    expect(seen.embedded[0]).toBe(`find: ${text}`);
    expect(seen.searches[0]).toMatchObject({ ...options, minVectorSimilarity: 0.1, text });
    expect(seen.searches[0]?.vector).toBeInstanceOf(Float32Array);
    expect(seen.searches[0]).not.toHaveProperty("queryPrefix");
  });

  // The store rejects content over the limit, so one LongMemEval evidence turn cannot go in as given.
  it("cuts a text over the content limit, never inside a surrogate pair, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exact = "a".repeat(4096);
    const over = `${"b".repeat(4095)}\u{1F9A6} tail`;
    const long = [exact, over].map((text, i) => ({ ...memories[0]!, evalId: `long${i}#0`, text }));
    const seen = spy();
    const backend = createFactaBackend({}, seen.open);
    try {
      expect((await backend.bulkLoad(long)).size).toBe(2);
      expect(seen.loaded.map((item) => (item as { text: string }).text)).toEqual([exact, "b".repeat(4095)]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/1 memory.*4096/));
    } finally {
      await backend.close();
      warn.mockRestore();
    }
  });

  it("removes its temp directory when the load fails", async () => {
    const seen = spy(() => ({ bulkRemember: () => Promise.reject(new Error("boom")) }));
    await expect(createFactaBackend({}, seen.open).bulkLoad(memories)).rejects.toThrow("boom");
    expect(seen.paths.map(tempDirGone)).toEqual([true]);
  });

  it("removes its temp directory when the stack cannot be opened", async () => {
    const paths: string[] = [];
    const open: OpenEvalStack = async (dbPath) => {
      paths.push(dbPath);
      throw new Error("no model");
    };
    await expect(createFactaBackend({}, open).bulkLoad(memories)).rejects.toThrow("no model");
    expect(paths.map(tempDirGone)).toEqual([true]);
  });

  it("refuses a search before the load, and closing twice is harmless", async () => {
    const backend = createFactaBackend({}, openHashingStack);
    await expect(backend.search({ text: "x", scopes: ["global"], now: NOW }, 5)).rejects.toThrow(/before/);
    await backend.close();
    await backend.close();
  });
});
