import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { createEvalStack, type EvalMemoryInput, type EvalStack } from "../../src/eval/wire.ts";
import { useTempDirs } from "../support/temp-dir.ts";

const failing = vi.hoisted(() => ({ usage: false }));

// Wraps the real SQLite store so one test can make the usage read fail.
vi.mock("../../src/adapters/sqlite/index.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/adapters/sqlite/index.ts")>();
  return {
    createSqliteStore: async (...args: Parameters<typeof real.createSqliteStore>) => {
      const store = await real.createSqliteStore(...args);
      const usage = { ...store.usage };
      usage.usage = (ids) => (failing.usage ? Promise.reject(new Error("locked")) : store.usage.usage(ids));
      return { ...store, usage };
    },
  };
});

const fake = createFakeEmbedder();
const given = { kind: "given", fingerprint: fake.fingerprint, dimensions: fake.dimensions } as const;
const CREATED = Date.UTC(2025, 0, 1);
const TEXTS = ["Run the linter before every commit", "Deploys happen on Tuesdays", "The linter config is in the root"];

const tempDir = useTempDirs();
const open: EvalStack[] = [];
afterEach(async () => {
  failing.usage = false;
  await Promise.all(open.splice(0).map((stack) => stack.close()));
});

async function makeStack(): Promise<EvalStack> {
  const stack = await createEvalStack({ dbPath: join(await tempDir(), "eval.db"), embedder: given });
  open.push(stack);
  return stack;
}

async function items(texts: readonly string[] = TEXTS): Promise<EvalMemoryInput[]> {
  const vectors = await fake.embed(texts);
  return texts.map((text, i) => ({ text, scope: "global", createdAt: CREATED + i, vector: vectors[i]! }));
}

async function query(text: string) {
  const [vector] = await fake.embed([text]);
  return { text, vector: vector!, scopes: ["global"], currentScope: null, limit: 10, now: CREATED + 86_400_000 } as const;
}

describe("createEvalStack", () => {
  it("returns version ids in input order, with their vectors stored", async () => {
    const stack = await makeStack();
    const input = await items();
    const ids = await stack.bulkRemember(input);
    expect(ids).toHaveLength(3);
    for (const [i, item] of input.entries()) {
      expect((await stack.nearest(item.vector!, ["global"], 1))[0]?.id).toBe(ids[i]);
    }
  });

  it("keeps duplicates as separate memories: no dedup", async () => {
    const stack = await makeStack();
    const ids = await stack.bulkRemember(await items([TEXTS[0]!, TEXTS[0]!]));
    expect(new Set(ids).size).toBe(2);
    expect(await stack.search(await query("linter commit"))).toHaveLength(2);
  });

  it("loads more than one transaction batch in order", async () => {
    const stack = await makeStack();
    const texts = Array.from({ length: 501 }, (_, i) => `made up note number${i}`);
    const input = await items(texts);
    const ids = await stack.bulkRemember(input);
    expect(new Set(ids).size).toBe(501);
    expect((await stack.nearest(input[500]!.vector!, ["global"], 1))[0]?.id).toBe(ids[500]);
  });

  it("gives identical ids and identical search results for the same input", async () => {
    const [first, second] = [await makeStack(), await makeStack()];
    const a = await first.bulkRemember(await items());
    const b = await second.bulkRemember(await items());
    expect(b).toEqual(a);
    expect(await second.search(await query("linter commit"))).toEqual(await first.search(await query("linter commit")));
  });

  it("pins the pinned items, and takes createdAt from the input", async () => {
    const stack = await makeStack();
    const input = await items();
    const ids = await stack.bulkRemember(input.map((item, i) => ({ ...item, pinned: i === 1 })));
    const found = await stack.candidates(await query("linter commit deploys tuesdays"));
    const byId = new Map(found.map((c) => [c.id, c] as const));
    expect(ids.map((id) => byId.get(id)?.pinned)).toEqual([false, true, false]);
    expect(ids.map((id) => byId.get(id)?.createdAt)).toEqual([CREATED, CREATED + 1, CREATED + 2]);
  });

  it("requires a vector per item with kind 'given' and writes nothing otherwise", async () => {
    const stack = await makeStack();
    const [first] = await items();
    await expect(stack.bulkRemember([first!, { text: "no vector", scope: "global", createdAt: CREATED }])).rejects.toThrow(
      /vector/,
    );
    expect(await stack.candidates(await query("linter commit"))).toEqual([]);
  });

  it("cannot embed with kind 'given'", async () => {
    const stack = await makeStack();
    await expect(stack.embed(["x"])).rejects.toThrow(/given/);
  });

  it("throws rather than score a degraded search, unless the caller asked for keyword only", async () => {
    const stack = await makeStack();
    await stack.bulkRemember(await items());
    const { vector: _vector, ...noVector } = await query("linter commit");
    await expect(stack.search(noVector)).rejects.toThrow(/keyword only/);
    await expect(stack.candidates(noVector)).rejects.toThrow(/keyword only/);
    expect(await stack.search({ ...noVector, vector: null })).not.toEqual([]);
    expect(await stack.candidates({ ...noVector, vector: null })).not.toEqual([]);
  });

  it("throws when usage cannot be read", async () => {
    const stack = await makeStack();
    await stack.bulkRemember(await items());
    failing.usage = true;
    await expect(stack.search(await query("linter commit"))).rejects.toThrow(/usage/);
    await expect(stack.candidates(await query("linter commit"))).rejects.toThrow(/usage/);
  });

  it("closes the store when the embedder cannot be loaded", async () => {
    const dir = await tempDir();
    const dbPath = join(dir, "eval.db");
    const notADirectory = join(dir, "models");
    await writeFile(notADirectory, "a file, so the model directory cannot be made (no network is reached)");
    await expect(createEvalStack({ dbPath, embedder: { kind: "onnx", modelsDir: notADirectory } })).rejects.toThrow();
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false); // SQLite removes it when the last connection closes
  });
});
