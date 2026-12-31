// `bun run release:version <x.y.z>`: one version for every published package and for the code.
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { manifestPath, PUBLISHED_PACKAGES, ROOT_DIR, VERSION_FILE, withDeclaredVersion } from "./packages.ts";

const NUMBER = "(?:0|[1-9]\\d*)";
const IDENTIFIER = `(?:${NUMBER}|\\d*[a-zA-Z-][0-9a-zA-Z-]*)`;
const RELEASE_VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${IDENTIFIER}(?:\\.${IDENTIFIER})*)?$`);

/** Semver with an optional prerelease and no build metadata (npm drops it). */
export function isReleaseVersion(v: string): boolean {
  return RELEASE_VERSION.test(v);
}

// The top-level field, at two spaces. Editing the text keeps the manifest's own layout.
const MANIFEST_VERSION = /^( {2}"version": ")[^"]*(")/m;

function withManifestVersion(source: string, path: string, version: string): string {
  if (!MANIFEST_VERSION.test(source)) throw new Error(`${path} has no top-level "version" field.`);
  return source.replace(MANIFEST_VERSION, `$1${version}$2`);
}

/** Returns the changed files. Every file is read and edited before the first one is written. */
export async function setVersions(rootDir: string, version: string): Promise<string[]> {
  if (!isReleaseVersion(version)) {
    throw new Error(`"${version}" is not a release version. Use x.y.z or x.y.z-rc.1, without "v".`);
  }
  const edits = [
    ...PUBLISHED_PACKAGES.map((dir) => {
      const path = manifestPath(dir);
      return { path, edit: (source: string) => withManifestVersion(source, path, version) };
    }),
    { path: VERSION_FILE, edit: (source: string) => withDeclaredVersion(source, version) },
  ];
  const results = await Promise.all(
    edits.map(async ({ path, edit }) => {
      const before = await readFile(join(rootDir, path), "utf8");
      return { path, before, after: edit(before) };
    }),
  );
  const changed = results.filter(({ before, after }) => before !== after);
  for (const { path, after } of changed) await writeFile(join(rootDir, path), after);
  return changed.map(({ path }) => path);
}

async function main(args: readonly string[]): Promise<void> {
  const [version, ...rest] = args;
  if (version === undefined || rest.length > 0) throw new Error("Usage: bun run release:version <x.y.z>");
  const changed = await setVersions(ROOT_DIR, version);
  // So the workspace versions recorded in bun.lock follow the manifests.
  execFileSync("bun", ["install", "--lockfile-only"], { cwd: ROOT_DIR, stdio: "inherit" });
  console.log(changed.length === 0 ? `Already at ${version}.` : `Set ${version} in:\n${changed.join("\n")}`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
