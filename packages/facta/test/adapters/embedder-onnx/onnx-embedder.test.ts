import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BGE_BASE_Q8, fingerprintOf, modelDir } from "../../../src/adapters/embedder-onnx/manifest.ts";
import {
  createOnnxEmbedder,
  ModelMissingError,
  type FeatureExtractor,
  type LoadPipeline,
} from "../../../src/adapters/embedder-onnx/onnx-embedder.ts";
import type { ModelManifest } from "../../../src/adapters/embedder-onnx/manifest.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const DIMS = 768;

// A tiny manifest so the test can "install" the files by writing a few bytes.
const MANIFEST: ModelManifest = {
  ...BGE_BASE_Q8,
  files: [{ path: "config.json", bytes: 2, sha256: "a".repeat(64) }],
};

async function installFiles(modelsDir: string): Promise<void> {
  const dir = modelDir(modelsDir, MANIFEST);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.json"), "{}");
  await writeFile(
    join(dir, "verified.json"),
    JSON.stringify({ revision: MANIFEST.revision, files: [{ path: "config.json", sha256: "a".repeat(64) }] }),
  );
}

/** Row i of a batch is filled with (global text index + 1), so order is checkable. */
function fakeLoader(calls: { loads: number; batches: string[][] }, overrides?: Partial<{ dims: (n: number) => number[]; fill: number }>): LoadPipeline {
  return async () => {
    calls.loads += 1;
    const extract: FeatureExtractor = async (texts) => {
      calls.batches.push([...texts]);
      const data = new Float32Array(texts.length * DIMS);
      texts.forEach((text, i) => data.fill(overrides?.fill ?? Number(text.replace("t", "")), i * DIMS, (i + 1) * DIMS));
      return { dims: overrides?.dims?.(texts.length) ?? [texts.length, DIMS], data };
    };
    return extract;
  };
}

describe("createOnnxEmbedder", () => {
  const makeDir = useTempDirs();

  it("exposes the fingerprint and dimensions and loads nothing on creation", async () => {
    const dir = await makeDir();
    const calls = { loads: 0, batches: [] as string[][] };

    const embedder = createOnnxEmbedder({ modelsDir: dir, manifest: MANIFEST, loadPipeline: fakeLoader(calls) });

    expect(embedder.fingerprint).toBe(fingerprintOf(MANIFEST));
    expect(embedder.dimensions).toBe(768);
    expect(calls.loads).toBe(0);
  });

  it("returns [] for no texts without loading the model", async () => {
    const dir = await makeDir();
    const calls = { loads: 0, batches: [] as string[][] };
    const embedder = createOnnxEmbedder({ modelsDir: dir, manifest: MANIFEST, loadPipeline: fakeLoader(calls) });

    expect(await embedder.embed([])).toEqual([]);
    expect(calls.loads).toBe(0);
  });

  it("runs 40 texts in 3 batches of at most 16, keeps order, and loads once", async () => {
    const dir = await makeDir();
    await installFiles(dir);
    const calls = { loads: 0, batches: [] as string[][] };
    const embedder = createOnnxEmbedder({
      modelsDir: dir,
      manifest: MANIFEST,
      batchSize: 16,
      loadPipeline: fakeLoader(calls),
    });
    const texts = Array.from({ length: 40 }, (_, i) => `t${i}`);

    const vectors = await embedder.embed(texts);

    expect(calls.batches.map((b) => b.length)).toEqual([16, 16, 8]);
    expect(calls.loads).toBe(1);
    expect(vectors.length).toBe(40);
    vectors.forEach((v, i) => {
      expect(v.length).toBe(DIMS);
      expect(v[0]).toBe(i);
      expect(v[DIMS - 1]).toBe(i);
    });
    await embedder.embed(["t1"]);
    expect(calls.loads).toBe(1);
  });

  it("gives each vector its own 3072-byte buffer", async () => {
    const dir = await makeDir();
    await installFiles(dir);
    const embedder = createOnnxEmbedder({
      modelsDir: dir,
      manifest: MANIFEST,
      loadPipeline: fakeLoader({ loads: 0, batches: [] }),
    });

    const [a, b] = await embedder.embed(["t1", "t2"]);

    expect(a!.buffer).not.toBe(b!.buffer);
    expect(a!.buffer.byteLength).toBe(DIMS * 4);
    expect(a!.byteOffset).toBe(0);
  });

  it("rejects when the pipeline answers with the wrong shape", async () => {
    const dir = await makeDir();
    await installFiles(dir);
    const embedder = createOnnxEmbedder({
      modelsDir: dir,
      manifest: MANIFEST,
      loadPipeline: fakeLoader({ loads: 0, batches: [] }, { dims: (n) => [n, 384] }),
    });

    await expect(embedder.embed(["t1"])).rejects.toThrow(/shape|dims/i);
  });

  it("rejects when the pipeline answers with NaN or Infinity", async () => {
    const dir = await makeDir();
    await installFiles(dir);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const embedder = createOnnxEmbedder({
        modelsDir: dir,
        manifest: MANIFEST,
        loadPipeline: fakeLoader({ loads: 0, batches: [] }, { fill: bad }),
      });
      await expect(embedder.embed(["t1"])).rejects.toThrow(/finite/i);
    }
  });

  it("rejects with ModelMissingError when files are missing, never loading the pipeline", async () => {
    const dir = await makeDir();
    const calls = { loads: 0, batches: [] as string[][] };
    const embedder = createOnnxEmbedder({ modelsDir: dir, manifest: MANIFEST, loadPipeline: fakeLoader(calls) });

    const error = (await embedder.embed(["t1"]).catch((e: unknown) => e)) as ModelMissingError;

    expect(error).toBeInstanceOf(ModelMissingError);
    expect(error.modelDir).toBe(modelDir(dir, MANIFEST));
    expect(error.message).toContain("npx --ignore-scripts @qvan-studio/facta init");
    expect(error.message).toContain("110 MB");
    expect(calls.loads).toBe(0);
  });

  it("rejects with ModelMissingError for a wrong-size file", async () => {
    const dir = await makeDir();
    await installFiles(dir);
    await writeFile(join(modelDir(dir, MANIFEST), "config.json"), "{ }");
    const embedder = createOnnxEmbedder({
      modelsDir: dir,
      manifest: MANIFEST,
      loadPipeline: fakeLoader({ loads: 0, batches: [] }),
    });

    await expect(embedder.embed(["t1"])).rejects.toBeInstanceOf(ModelMissingError);
  });

  it("succeeds on a later call once the files appear (a failed load is not memoized)", async () => {
    const dir = await makeDir();
    const calls = { loads: 0, batches: [] as string[][] };
    const embedder = createOnnxEmbedder({ modelsDir: dir, manifest: MANIFEST, loadPipeline: fakeLoader(calls) });
    await expect(embedder.embed(["t1"])).rejects.toBeInstanceOf(ModelMissingError);

    await installFiles(dir);

    expect((await embedder.embed(["t1"])).length).toBe(1);
  });

  it("retries the load after the pipeline itself failed to load", async () => {
    const dir = await makeDir();
    await installFiles(dir);
    let attempts = 0;
    const inner = fakeLoader({ loads: 0, batches: [] });
    const embedder = createOnnxEmbedder({
      modelsDir: dir,
      manifest: MANIFEST,
      loadPipeline: async (d, o) => {
        attempts += 1;
        if (attempts === 1) throw new Error("native load failed");
        return inner(d, o);
      },
    });

    await expect(embedder.embed(["t1"])).rejects.toThrow("native load failed");
    expect((await embedder.embed(["t1"])).length).toBe(1);
  });

  it("warmUp loads the model without embedding", async () => {
    const dir = await makeDir();
    await installFiles(dir);
    const calls = { loads: 0, batches: [] as string[][] };
    const embedder = createOnnxEmbedder({ modelsDir: dir, manifest: MANIFEST, loadPipeline: fakeLoader(calls) });

    await embedder.warmUp();

    expect(calls.loads).toBe(1);
    expect(calls.batches).toEqual([]);
  });

  it("serializes concurrent embed calls in FIFO order", async () => {
    const dir = await makeDir();
    await installFiles(dir);
    const log: string[] = [];
    let active = 0;
    let maxActive = 0;
    const embedder = createOnnxEmbedder({
      modelsDir: dir,
      manifest: MANIFEST,
      batchSize: 1,
      loadPipeline: async () => async (texts) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        log.push(texts[0]!);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { dims: [texts.length, DIMS], data: new Float32Array(texts.length * DIMS) };
      },
    });

    await Promise.all([embedder.embed(["t1", "t2"]), embedder.embed(["t3"]), embedder.embed(["t4"])]);

    expect(log).toEqual(["t1", "t2", "t3", "t4"]);
    expect(maxActive).toBe(1);
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects threads = %s at creation", (threads) => {
    expect(() => createOnnxEmbedder({ modelsDir: "/unused", threads })).toThrow(/threads/);
  });

  it.each([0, -2, 2.5])("rejects batchSize = %s at creation", (batchSize) => {
    expect(() => createOnnxEmbedder({ modelsDir: "/unused", batchSize })).toThrow(/batchSize/);
  });

  it("passes the thread count and dtype to the loader", async () => {
    const dir = await makeDir();
    await installFiles(dir);
    let seen: { dir: string; dtype: string; threads: number } | undefined;
    const embedder = createOnnxEmbedder({
      modelsDir: dir,
      manifest: MANIFEST,
      threads: 3,
      loadPipeline: async (d, o) => {
        seen = { dir: d, dtype: o.dtype, threads: o.threads };
        return fakeLoader({ loads: 0, batches: [] })(d, o);
      },
    });

    await embedder.warmUp();

    expect(seen).toEqual({ dir: modelDir(dir, MANIFEST), dtype: "q8", threads: 3 });
  });
});
