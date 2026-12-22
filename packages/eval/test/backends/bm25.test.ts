import { describe, expect, it } from "vitest";
import type { EvalMemory } from "../../src/backend.ts";
import { createBm25Backend } from "../../src/backends/bm25.ts";

const mem = (evalId: string, text: string, scope = "global"): EvalMemory => ({
  evalId,
  text,
  scope,
  createdAt: "2023-01-01T00:00:00.000Z",
});

const memories = [
  mem("a#0", "the deploy job runs on fridays"),
  mem("a#1", "the cat likes tuna and the cat sleeps"),
  mem("a#2", "the widgets repo moved to pnpm"),
  mem("a#3", "pnpm pnpm pnpm", "repo-x"),
];
const query = (text: string, scopes: readonly string[] = ["global"]) => ({ text, scopes, now: "2023-02-01T00:00:00.000Z" });

describe("bm25 backend", () => {
  it("is named bm25 and maps every evalId to a unique m<index> id", async () => {
    const backend = createBm25Backend();
    const map = await backend.bulkLoad(memories);
    expect(backend.name).toBe("bm25");
    expect([...map.entries()]).toEqual([["a#0", "m0"], ["a#1", "m1"], ["a#2", "m2"], ["a#3", "m3"]]);
  });

  it("ranks the document with the rare query term first", async () => {
    const backend = createBm25Backend();
    await backend.bulkLoad(memories);
    expect((await backend.search(query("which day does the deploy run fridays"), 10))[0]).toBe("m0");
    expect((await backend.search(query("tuna"), 10))).toEqual(["m1"]);
  });

  it("filters by scope", async () => {
    const backend = createBm25Backend();
    await backend.bulkLoad(memories);
    expect(await backend.search(query("pnpm"), 10)).toEqual(["m2"]);
    expect(await backend.search(query("pnpm", ["repo-x"]), 10)).toEqual(["m3"]);
    expect(await backend.search(query("pnpm", ["global", "repo-x"]), 10)).toEqual(["m3", "m2"]);
  });

  it("honours k and returns nothing for terms that match no document", async () => {
    const backend = createBm25Backend();
    await backend.bulkLoad(memories);
    expect(await backend.search(query("the"), 2)).toHaveLength(2);
    expect(await backend.search(query("zebra"), 10)).toEqual([]);
  });

  it("breaks score ties by backend id ascending", async () => {
    const backend = createBm25Backend();
    await backend.bulkLoad([mem("x#0", "alpha beta"), mem("x#1", "alpha beta")]);
    expect(await backend.search(query("alpha"), 10)).toEqual(["m0", "m1"]);
  });

  it("applies the k1 option", async () => {
    const docs = [mem("x#0", "alpha alpha alpha"), mem("x#1", "alpha beta")];
    const withTf = createBm25Backend();
    await withTf.bulkLoad([docs[1] as EvalMemory, docs[0] as EvalMemory]);
    expect((await withTf.search(query("alpha"), 10))[0]).toBe("m1"); // higher term frequency wins
    const noTf = createBm25Backend({ k1: 0, b: 0 });
    await noTf.bulkLoad([docs[1] as EvalMemory, docs[0] as EvalMemory]);
    expect(await noTf.search(query("alpha"), 10)).toEqual(["m0", "m1"]); // k1 = 0: tf ignored, tie by id
  });
});
