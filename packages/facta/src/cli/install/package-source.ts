import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { z } from "zod";
import { npxCommand, PACKAGE_NAME } from "../../home/npx-command.ts";
import { isVersion } from "./compare-versions.ts";

/*
 * What `facta init` copies: the running package and its dependency closure, found the way Node
 * resolves it. Not the whole node_modules: that may belong to a project or hold global packages.
 */

export interface PackageSource {
  /** The running package, `<baseDir>/node_modules/@qvan-studio/facta`. */
  readonly pkgRoot: string;
  readonly baseDir: string;
  readonly version: string;
  readonly sourceKind: "nested" | "hoisted";
  /** Package directories to copy, relative to `baseDir`; none lies inside another. */
  readonly directories: readonly string[];
  /** Every package Facta needs, relative to `baseDir`, including those inside another. */
  readonly packages: readonly string[];
}

export class InstallSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstallSourceError";
  }
}

const NOT_PUBLISHED = `facta init must run from the published package: ${npxCommand("init")}`;
const LINKED = `Facta was installed by a package manager that links packages. Run ${npxCommand("init")}.`;

/** transformers.js depends on it for browsers; its Node build never loads it, and it is 140 MB. */
const NEVER_LOADED: ReadonlySet<string> = new Set(["onnxruntime-web"]);

const DependenciesSchema = z.record(z.string(), z.string()).optional();
const ManifestSchema = z.looseObject({
  name: z.string().optional(),
  version: z.string().optional(),
  dependencies: DependenciesSchema,
  optionalDependencies: DependenciesSchema,
  peerDependencies: DependenciesSchema,
});
type Manifest = z.infer<typeof ManifestSchema>;

interface Found {
  readonly dir: string;
  readonly manifest: Manifest;
}

/** Null when there is no package.json in `dir`. */
async function readManifest(dir: string): Promise<Manifest | null> {
  let text: string;
  try {
    text = await readFile(join(dir, "package.json"), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  try {
    return ManifestSchema.parse(JSON.parse(text));
  } catch {
    throw new InstallSourceError(`Cannot read ${join(dir, "package.json")}. Run ${npxCommand("init")} again.`);
  }
}

const isInside = (parent: string, child: string): boolean => child.startsWith(parent + sep);

/** The nearest directory at or above the entry whose package.json is Facta's. */
async function findPackageRoot(entryPath: string): Promise<Found> {
  let dir: string;
  try {
    dir = dirname(await realpath(entryPath));
  } catch {
    throw new InstallSourceError(NOT_PUBLISHED);
  }
  for (; dirname(dir) !== dir; dir = dirname(dir)) {
    const manifest = await readManifest(dir);
    if (manifest?.name === PACKAGE_NAME) return { dir, manifest };
  }
  throw new InstallSourceError(NOT_PUBLISHED);
}

function baseDirOf(pkgRoot: string): string {
  const scope = dirname(pkgRoot);
  const modules = dirname(scope);
  if (basename(pkgRoot) !== "facta" || basename(scope) !== "@qvan-studio" || basename(modules) !== "node_modules") {
    throw new InstallSourceError(NOT_PUBLISHED);
  }
  return dirname(modules);
}

/** Looks in `node_modules/<name>` of `from`, then of each parent up to `baseDir`. */
async function resolveDependency(name: string, from: string, baseDir: string): Promise<Found | null> {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    const manifest = await readManifest(candidate);
    if (manifest !== null) {
      // A link anywhere on the way, or a name that climbs out: copying would not reproduce it.
      const real = await realpath(candidate);
      if (real !== candidate || !isInside(join(baseDir, "node_modules"), real)) throw new InstallSourceError(LINKED);
      return { dir: candidate, manifest };
    }
    if (dir === baseDir || dirname(dir) === dir) return null;
  }
}

/** Name to "required"; a name that is also optional is optional, and so is every peer. */
function dependenciesOf(manifest: Manifest): ReadonlyMap<string, boolean> {
  const optional = Object.keys({ ...manifest.peerDependencies, ...manifest.optionalDependencies });
  const all = new Map([
    ...Object.keys(manifest.dependencies ?? {}).map((name) => [name, true] as const),
    ...optional.map((name) => [name, false] as const),
  ]);
  return new Map([...all].filter(([name]) => !NEVER_LOADED.has(name)));
}

/** Every package directory the root needs, breadth first, and the root's own direct dependencies. */
async function walkClosure(root: Found, baseDir: string): Promise<{ all: string[]; direct: string[] }> {
  const queue: Found[] = [root];
  const seen = new Set([root.dir]);
  const direct: string[] = [];
  for (const current of queue) {
    for (const [name, required] of dependenciesOf(current.manifest)) {
      const found = await resolveDependency(name, current.dir, baseDir);
      if (found === null) {
        if (!required) continue;
        const owner = current.manifest.name ?? current.dir;
        throw new InstallSourceError(
          `The dependency "${name}" of "${owner}" is missing. Run ${npxCommand("init")} again.`,
        );
      }
      if (current === root) direct.push(found.dir);
      if (seen.has(found.dir)) continue;
      seen.add(found.dir);
      queue.push(found);
    }
  }
  return { all: [...seen], direct };
}

export async function findPackageSource(entryPath: string): Promise<PackageSource> {
  const root = await findPackageRoot(entryPath);
  const baseDir = baseDirOf(root.dir);
  const version = root.manifest.version ?? "";
  if (!isVersion(version)) throw new InstallSourceError(`The Facta package has no usable version ("${version}").`);
  const { all, direct } = await walkClosure(root, baseDir);
  const outermost = all.filter((dir) => !all.some((other) => isInside(other, dir)));
  return {
    pkgRoot: root.dir,
    baseDir,
    version,
    sourceKind: direct.every((dir) => isInside(root.dir, dir)) ? "nested" : "hoisted",
    directories: outermost.map((dir) => relative(baseDir, dir)),
    packages: all.map((dir) => relative(baseDir, dir)),
  };
}
