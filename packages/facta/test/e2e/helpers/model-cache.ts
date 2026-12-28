import { createHash } from "node:crypto";
import { cp, lstat, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Where the model is kept between runs. The folder is named after the model manifest, so a changed model is downloaded once
 * and replaces the old one. The manifest is read as a file: E2E code imports no product module.
 */

const REPO = fileURLToPath(new URL("../../../../..", import.meta.url));
const PREFIX = "models-";
const HASH_CHARS = 12;

export interface ModelCacheOptions {
  /** The test's own cache folder: the only place where anything is removed. */
  readonly root: string;
  readonly manifest: string;
  /** `FACTA_E2E_MODELS`, which CI sets: used exactly, and nothing is removed. */
  readonly fixed: string | undefined;
}

const defaults = (): ModelCacheOptions => ({
  root: join(REPO, "node_modules/.cache/facta-e2e"),
  manifest: join(REPO, "packages/facta/src/adapters/embedder-onnx/manifest.ts"),
  fixed: process.env.FACTA_E2E_MODELS,
});

async function cacheDir({ root, manifest, fixed }: ModelCacheOptions): Promise<string> {
  if (fixed !== undefined) return fixed;
  const hash = createHash("sha256").update(await readFile(manifest)).digest("hex");
  return join(root, `${PREFIX}${hash.slice(0, HASH_CHARS)}`);
}

const hasModel = (dir: string): Promise<boolean> => readdir(dir).then((names) => names.length > 0, () => false);

/** Before `init`, which then finds the model in the home; without a cached one it downloads it. */
export async function seedModel(modelsDir: string, options = defaults()): Promise<void> {
  const cache = await cacheDir(options);
  if (await hasModel(cache)) await cp(cache, modelsDir, { recursive: true });
}

/** A link is not a directory to `readdir`, so none is followed. `<current>.<pid>` may be another run's copy. */
async function removeOtherModels(root: string, current: string): Promise<void> {
  if ((await lstat(root)).isSymbolicLink()) return;
  const entries = await readdir(root, { withFileTypes: true });
  const old = entries.filter(
    (entry) => entry.isDirectory() && entry.name.startsWith(PREFIX) && entry.name !== current && !entry.name.startsWith(`${current}.`),
  );
  await Promise.all(old.map((entry) => rm(join(root, entry.name), { recursive: true, force: true })));
}

/** After `init`: what it downloaded, for the next home and the next run. */
export async function cacheModel(modelsDir: string, options = defaults()): Promise<void> {
  const cache = await cacheDir(options);
  if (await hasModel(cache)) return;
  const partial = `${cache}.${process.pid}`;
  await cp(modelsDir, partial, { recursive: true });
  await rm(cache, { recursive: true, force: true });
  await rename(partial, cache); // whole or not at all
  if (options.fixed === undefined) await removeOtherModels(options.root, basename(cache));
}
