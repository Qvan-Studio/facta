// `bun run release:check-pack <outDir> <version>`: inspects the tarballs that will be published.
import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Manifest } from "./packages.ts";
import { PUBLISHED_PACKAGES } from "./packages.ts";
import { tarballName } from "./pack.ts";

export const MAX_TARBALL_BYTES = 5 * 1024 * 1024;

export interface TarballFacts {
  manifest: Manifest;
  /** File paths inside the tarball, relative to the package root. */
  entries: readonly string[];
  bytes: number;
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const UNREWRITTEN = /^(workspace|catalog):/;
/** `@qvan-studio/facta-protocol/testing` reads these at run time. */
const GOLDEN = { package: "@qvan-studio/facta-protocol", prefix: "test/golden/" };
/** What `@qvan-studio/facta` loads by path at run time: neither `bin` nor `exports` names these. */
export const RUNTIME = {
  package: "@qvan-studio/facta",
  files: [
    "dist/cli/main.js",
    "dist/hook-bundle.js",
    "dist/hook-bundle.LICENSE",
    "dist/viewer/index.html",
    "dist/viewer/app.css",
    "dist/viewer/main.js",
  ],
};
const INTERNAL = /^@qvan-studio\/facta(-|$)/;
const FORBIDDEN = [/^(src|test)\//, /(^|\/)\.tsbuild\//, /\.db(-wal|-shm)?$/, /(^|\/)\.env[^/]*$/, /\.tsbuildinfo$/];

const values = (value: unknown): unknown[] =>
  typeof value === "object" && value !== null ? Object.values(value) : [];

/** The files a consumer can reach: `bin` and each export's `types` and `default`. */
function targets({ bin, exports }: Manifest): string[] {
  const subpaths = typeof exports === "string" ? [exports] : values(exports);
  const exported = subpaths.flatMap((subpath) => {
    if (typeof subpath === "string") return [subpath];
    const { types, default: fallback } = subpath as Manifest;
    return [types, fallback];
  });
  const bins = typeof bin === "string" ? [bin] : values(bin);
  return [...bins, ...exported]
    .filter((target): target is string => typeof target === "string")
    .map((target) => target.replace(/^\.\//, ""));
}

/** Why a dependency cannot be published like this, or null. The packages are released in lockstep. */
function rangeError(name: string, range: string, version: string): string | null {
  if (UNREWRITTEN.test(range)) return `is still "${range}"; pack with bun pm pack.`;
  if (INTERNAL.test(name) && range !== version) return `is "${range}", not this release's ${version}.`;
  return null;
}

function manifestErrors(manifest: Manifest, version: string): string[] {
  const ranges = DEPENDENCY_FIELDS.flatMap((key) =>
    Object.entries((manifest[key] ?? {}) as Record<string, string>).flatMap(([name, range]) => {
      const error = rangeError(name, range, version);
      return error === null ? [] : [`${key}.${name} ${error}`];
    }),
  );
  const wrong = manifest.version === version ? [] : [`version is ${String(manifest.version)}, not ${version}.`];
  return [...wrong, ...ranges];
}

function entryErrors({ manifest, entries }: TarballFacts): string[] {
  const present = new Set(entries);
  const shipsGolden = manifest.name === GOLDEN.package;
  const runtime = manifest.name === RUNTIME.package ? RUNTIME.files : [];
  const missing = [...targets(manifest), ...runtime, "LICENSE", "README.md"]
    .filter((target) => !present.has(target))
    .map((target) => `${target} is missing. Was the workspace built (bun run build)?`);
  const forbidden = entries
    .filter((entry) => !(shipsGolden && entry.startsWith(GOLDEN.prefix)))
    .filter((entry) => FORBIDDEN.some((pattern) => pattern.test(entry)))
    .map((entry) => `${entry} must not be published; fix "files" in package.json.`);
  const golden =
    shipsGolden && !entries.some((entry) => entry.startsWith(GOLDEN.prefix))
      ? [`nothing under ${GOLDEN.prefix}, which its ./testing export reads.`]
      : [];
  return [...new Set(missing), ...forbidden, ...golden];
}

export function checkTarball(facts: TarballFacts, version: string): string[] {
  const size =
    facts.bytes < MAX_TARBALL_BYTES ? [] : [`${facts.bytes} bytes; the limit is ${MAX_TARBALL_BYTES}.`];
  return [...manifestErrors(facts.manifest, version), ...entryErrors(facts), ...size];
}

const tar = async (args: string[]): Promise<string> =>
  (await promisify(execFile)("tar", args, { maxBuffer: 16 * 1024 * 1024 })).stdout;

async function readFacts(tarball: string): Promise<TarballFacts> {
  const entries = (await tar(["-tzf", tarball]))
    .split("\n")
    .filter((line) => line !== "" && !line.endsWith("/"))
    .map((line) => line.replace(/^package\//, ""));
  const manifest = JSON.parse(await tar(["-xzOf", tarball, "package/package.json"])) as Manifest;
  return { manifest, entries, bytes: (await stat(tarball)).size };
}

/** Checks that `outDir` holds exactly the release's tarballs, and each one of them. */
export async function checkPackDir(outDir: string, version: string): Promise<string[]> {
  const expected = PUBLISHED_PACKAGES.map((dir) => tarballName(dir, version));
  const found = (await readdir(outDir)).filter((name) => name.endsWith(".tgz"));
  const missing = expected.filter((name) => !found.includes(name)).map((name) => `missing tarball ${name}.`);
  // The workflow uploads every *.tgz here, so a stray one would go into the GitHub Release.
  const extra = found.filter((name) => !expected.includes(name)).map((name) => `unexpected tarball ${name}.`);
  const contents = await Promise.all(
    expected
      .filter((name) => found.includes(name))
      .map(async (name) => {
        const errors = checkTarball(await readFacts(join(outDir, name)), version);
        return errors.map((error) => `${name}: ${error}`);
      }),
  );
  return [...missing, ...extra, ...contents.flat()];
}

async function main(args: readonly string[]): Promise<void> {
  const [outDir, version, ...rest] = args;
  if (outDir === undefined || version === undefined || rest.length > 0) {
    throw new Error("Usage: bun run release:check-pack <outDir> <version>");
  }
  const errors = await checkPackDir(outDir, version);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  console.log(`The ${PUBLISHED_PACKAGES.length} tarballs for ${version} pass the pack checks.`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
