import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/*
 * The workspace build as an installed package. `facta init` refuses to run from a source checkout, so the three packages are
 * packed and installed into the test's directory first, the way `npx` lays them out.
 */

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const TIMEOUT_MS = 5 * 60_000;
const PACKAGES = { facta: "@qvan-studio/facta", protocol: "@qvan-studio/facta-protocol", relay: "@qvan-studio/facta-relay" } as const;
const run = promisify(execFile);

/** Bun packs and installs, and gives `init` a terminal. The Facta processes get a PATH without it. */
export function bunPath(): string {
  const dir = (process.env.PATH ?? "").split(delimiter).find((entry) => existsSync(join(entry, "bun")));
  if (dir === undefined) throw new Error("bun is not on PATH");
  return join(dir, "bun");
}

async function pack(name: keyof typeof PACKAGES, destination: string): Promise<string> {
  const before = await readdir(destination);
  await run(bunPath(), ["pm", "pack", "--destination", destination], { cwd: join(REPO, "packages", name), timeout: TIMEOUT_MS });
  const made = (await readdir(destination)).filter((file) => !before.includes(file));
  if (made.length !== 1) throw new Error(`packing ${name} made ${made.length} files`);
  return join(destination, made[0] as string);
}

/** Packs and installs the built packages; returns the entry script. Needs `bun run build` first. */
export async function installPackage(root: string): Promise<string> {
  await stat(join(REPO, "packages/facta/dist/hook-bundle.js")).catch(() => {
    throw new Error("packages/facta is not built: run bun run build first");
  });
  const stage = join(root, "stage");
  await mkdir(stage);
  const facta = await pack("facta", stage);
  const overrides = { [PACKAGES.protocol]: await pack("protocol", stage), [PACKAGES.relay]: await pack("relay", stage) };
  await writeFile(join(stage, "package.json"), JSON.stringify({ private: true, dependencies: { [PACKAGES.facta]: facta }, overrides }));
  await run(bunPath(), ["install", "--linker", "hoisted", "--production"], { cwd: stage, timeout: TIMEOUT_MS });
  return join(stage, "node_modules", PACKAGES.facta, "bin/facta.js");
}

const hasModel = (dir: string): Promise<boolean> => readdir(dir).then((names) => names.length > 0, () => false);

/** Where the model is kept between runs. */
const modelCache = (): string => process.env.FACTA_E2E_MODELS ?? join(REPO, "node_modules/.cache/facta-e2e/models");

/** Before `init`, which then finds the model in the home; without a cached one it downloads it. */
export async function seedModel(modelsDir: string): Promise<void> {
  if (await hasModel(modelCache())) await cp(modelCache(), modelsDir, { recursive: true });
}

/** After `init`: what it downloaded, for the next home and the next run. */
export async function cacheModel(modelsDir: string): Promise<void> {
  if (await hasModel(modelCache())) return;
  const partial = `${modelCache()}.${process.pid}`;
  await cp(modelsDir, partial, { recursive: true });
  await rm(modelCache(), { recursive: true, force: true });
  await rename(partial, modelCache()); // whole or not at all
}
