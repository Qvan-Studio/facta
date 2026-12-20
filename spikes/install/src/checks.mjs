// Shared spike checks. A driver (node:sqlite, better-sqlite3 or bun:sqlite) is passed in, so the
// checks never import a SQLite binding. The result shape (SpikeResult) is the contract read by
// scripts/finalize.mjs and scripts/summary.mjs.
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { readPackageVersion, readSharpPlatformPackage } from "./pkg-info.mjs";

/**
 * @typedef {object} SpikeDb
 * @property {(sql: string) => void} exec
 * @property {(sql: string, params?: unknown[]) => unknown[]} all
 * @property {(sql: string, params?: unknown[]) => void} run
 * @property {() => void} loadVec            loads sqlite-vec into this connection
 * @property {() => void} close
 *
 * @typedef {object} SpikeDriver
 * @property {string} name                   "node-sqlite" | "better-sqlite3" | "bun-sqlite"
 * @property {Record<string, unknown>} [meta]  driver facts copied into the result (bun: customSqlite, vecFrom)
 * @property {(file: string) => SpikeDb} open
 *
 * @typedef {object} CheckResult
 * @property {boolean} ok
 * @property {number} ms
 * @property {string} [error]
 *
 * @typedef {object} SpikeResult
 * @property {string} candidate
 * @property {{ platform: string, arch: string, node?: string, bun?: string, npm?: string }} runtime
 * @property {{ sqlite?: string, vec?: string, transformers?: string, onnxruntime?: string, sharp?: string, sharpPlatformPackage?: string }} versions
 * @property {Record<"open"|"fts5"|"vec_load"|"vec_knn"|"model_load"|"embed", CheckResult>} checks
 * @property {{ startedAtMs: number, totalMs: number, vectorSource: "model"|"synthetic", modelCacheWarm: boolean, customSqlite?: string, vecFrom?: string, preloaded?: Record<string, unknown> }} meta
 */

export const CHECK_NAMES = ["open", "fts5", "vec_load", "vec_knn", "model_load", "embed"];

export const MODEL_ID = "Xenova/bge-base-en-v1.5";
export const MODEL_REVISION = "4d6cd88e18e51a5e020c2c305726d76ada9c03cf";
const DIMENSIONS = 768;
const NORM_TOLERANCE = 1e-3;
const SELF_DISTANCE_TOLERANCE = 1e-3;

const TEXTS = ["Use pnpm in this repo", "Run the tests with vitest", "Deploy on Fridays is forbidden"];

/** Deterministic unit vector, so the two made-up rows are the same on every run. */
function madeUpVector(seed) {
  const v = new Float32Array(DIMENSIONS);
  let state = seed;
  for (let i = 0; i < DIMENSIONS; i++) {
    state = (state * 1664525 + 1013904223) % 4294967296;
    v[i] = state / 4294967296 - 0.5;
  }
  return normalize(v);
}

function normalize(v) {
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}

const asBlob = (v) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

/** Runs one check, recording ok/ms/error. A throw becomes ok:false; it never escapes. */
async function timed(fn) {
  const start = performance.now();
  try {
    await fn();
    return { ok: true, ms: Math.round(performance.now() - start) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, ms: Math.round(performance.now() - start), error: message };
  }
}

function checkFts5(db) {
  db.exec("create virtual table docs using fts5(body)");
  for (const text of TEXTS) db.run("insert into docs(body) values (?)", [text]);
  const rows = db.all("select body from docs where docs match 'pnpm' order by bm25(docs)");
  if (rows.length === 0 || rows[0].body !== TEXTS[0]) {
    throw new Error(`MATCH 'pnpm' returned ${JSON.stringify(rows)}, expected "${TEXTS[0]}" first`);
  }
}

function checkVecLoad(db, versions) {
  db.loadVec();
  versions.vec = String(db.all("select vec_version() as v")[0].v);
}

export function checkVecKnn(db, queryVector) {
  db.exec("create virtual table v using vec0(embedding float[768] distance_metric=cosine)");
  const rows = [queryVector, madeUpVector(1), madeUpVector(2)];
  rows.forEach((vector, i) => {
    db.run("insert into v(rowid, embedding) values (?, ?)", [BigInt(i + 1), asBlob(vector)]);
  });
  const hits = db.all("select rowid, distance from v where embedding match ? and k = 2 order by distance", [
    asBlob(queryVector),
  ]);
  if (hits.length !== 2 || Number(hits[0].rowid) !== 1) {
    throw new Error(`KNN (k = 2) returned ${JSON.stringify(hits, (_, x) => (typeof x === "bigint" ? Number(x) : x))}, expected rowid 1 first`);
  }
  const { distance } = hits[0];
  if (typeof distance !== "number" || !(Math.abs(distance) <= SELF_DISTANCE_TOLERANCE)) {
    throw new Error(`distance of a vector to itself is ${distance}, expected about 0`);
  }
}

async function loadExtractor(modelDir) {
  const { pipeline, env } = await import("@huggingface/transformers");
  if (modelDir) env.cacheDir = modelDir;
  return pipeline("feature-extraction", MODEL_ID, { dtype: "q8", revision: MODEL_REVISION });
}

export async function embedOnce(extractor) {
  const output = await extractor(TEXTS[0], { pooling: "cls", normalize: true });
  const vector = Float32Array.from(output.data);
  if (vector.length !== DIMENSIONS) throw new Error(`expected ${DIMENSIONS} dimensions, got ${vector.length}`);
  const norm = Math.hypot(...vector);
  // Written so that NaN fails: every comparison with NaN is false.
  if (!(Math.abs(norm - 1) <= NORM_TOLERANCE)) throw new Error(`L2 norm ${norm} is not within ${NORM_TOLERANCE} of 1`);
  return vector;
}

function dirHasFiles(dir) {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

function runtimeInfo() {
  const bun = typeof Bun !== "undefined" ? Bun.version : undefined;
  return {
    platform: process.platform,
    arch: process.arch,
    node: bun ? undefined : process.versions.node,
    bun,
  };
}

/** Best effort: the installed versions of the native-adjacent packages, looked up on disk. */
function installedVersions() {
  try {
    const require = createRequire(import.meta.url);
    const dirs = require.resolve.paths("sharp") ?? [];
    return {
      transformers: readPackageVersion(dirs, "@huggingface/transformers"),
      onnxruntime: readPackageVersion(dirs, "onnxruntime-node"),
      sharp: readPackageVersion(dirs, "sharp"),
      sharpPlatformPackage: readSharpPlatformPackage(dirs, process.platform, process.arch),
    };
  } catch {
    return {};
  }
}

/**
 * Runs every check in order. A failing check never stops the later independent ones.
 * @param {SpikeDriver} driver
 * @param {{ modelDir?: string }} [opts]
 * @returns {Promise<SpikeResult>}
 */
export async function runChecks(driver, opts = {}) {
  const startedAtMs = Date.now();
  const start = performance.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "facta-spike-"));
  const versions = installedVersions();
  const checks = {};
  const modelCacheWarm = dirHasFiles(opts.modelDir);
  let db;
  let extractor;
  let embedded;

  checks.open = await timed(() => {
    db = driver.open(path.join(dir, "spike.db"));
    versions.sqlite = String(db.all("select sqlite_version() as v")[0].v);
  });
  checks.fts5 = await timed(() => checkFts5(db));
  checks.vec_load = await timed(() => checkVecLoad(db, versions));
  checks.model_load = await timed(async () => {
    extractor = await loadExtractor(opts.modelDir);
  });
  checks.embed = await timed(async () => {
    embedded = await embedOnce(extractor);
  });
  // vec_knn needs a loaded extension; it uses the embedded vector, or a made-up one when embed failed.
  const queryVector = embedded ?? madeUpVector(0);
  checks.vec_knn = await timed(() => checkVecKnn(db, queryVector));

  try {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // cleanup of the temp dir must not change a check result
  }

  return {
    candidate: driver.name,
    runtime: runtimeInfo(),
    versions,
    checks: Object.fromEntries(CHECK_NAMES.map((name) => [name, checks[name]])),
    meta: {
      startedAtMs,
      totalMs: Math.round(performance.now() - start),
      vectorSource: embedded ? "model" : "synthetic",
      modelCacheWarm,
      ...driver.meta,
    },
  };
}

/** Bin entry: print one JSON line on stdout, exit 1 if any check failed. */
export async function runMain(driver) {
  const result = await runChecks(driver, { modelDir: process.env.FACTA_SPIKE_MODEL_DIR });
  const failed = Object.values(result.checks).some((c) => !c.ok);
  // Exit from the write callback: onnxruntime can keep the event loop alive, and a pipe may not be flushed yet.
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(failed ? 1 : 0));
}
