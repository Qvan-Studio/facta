// `bun run release:verify <tag>`: fails unless the repository is ready to release that tag. It
// prints only `key=value` lines to stdout, which the workflow appends to $GITHUB_OUTPUT.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { changelogSection, missingSection, readChangelog } from "./changelog.ts";
import {
  declaredVersion,
  type Manifest,
  PUBLISHED_PACKAGES,
  readManifest,
  ROOT_DIR,
  VERSION_FILE,
  workspaceDirs,
} from "./packages.ts";
import { blockingTag, readReleaseTags } from "./release-tags.ts";
import { isReleaseVersion } from "./set-version.ts";

export interface ReleaseInfo {
  version: string;
  prerelease: boolean;
  npmTag: "latest" | "next";
}

const REPOSITORY_URL = "git+https://github.com/Qvan-Studio/facta.git";
const LICENSE_ID = "AGPL-3.0-only";
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

export function parseTag(tag: string): ReleaseInfo {
  const version = tag.slice(1);
  if (!tag.startsWith("v") || !isReleaseVersion(version)) {
    throw new Error(`Tag "${tag}" is not v<semver>, such as v1.2.0 or v1.2.0-rc.1.`);
  }
  const prerelease = version.includes("-");
  return { version, prerelease, npmTag: prerelease ? "next" : "latest" };
}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Manifest)[key] : undefined;

/** Errors in one published manifest. `unpublished` holds the names a release would leave out. */
function manifestErrors(dir: string, manifest: Manifest, version: string, unpublished: Set<unknown>): string[] {
  const repository = manifest.repository;
  const dependencies = DEPENDENCY_FIELDS.flatMap((key) => Object.keys((manifest[key] ?? {}) as Manifest));
  const checks: (readonly [boolean, string])[] = [
    [manifest.version === version, `version is ${String(manifest.version)}, but the tag says ${version}`],
    [manifest.private !== true, "is private, so it cannot be published"],
    [field(repository, "url") === REPOSITORY_URL, `repository.url must be ${REPOSITORY_URL}`],
    [field(repository, "directory") === `packages/${dir}`, `repository.directory must be packages/${dir}`],
    [field(manifest.publishConfig, "access") === "public", 'publishConfig.access must be "public"'],
    [manifest.license === LICENSE_ID, `license must be ${LICENSE_ID}`],
    ...dependencies.map(
      (name) => [!unpublished.has(name), `depends on ${name}, which the release does not publish`] as const,
    ),
  ];
  return checks.filter(([ok]) => !ok).map(([, message]) => `packages/${dir}: ${message}.`);
}

export async function verifyManifests(rootDir: string, info: ReleaseInfo): Promise<string[]> {
  const published: readonly string[] = PUBLISHED_PACKAGES;
  const all = await Promise.all(
    (await workspaceDirs(rootDir)).map(async (dir) => ({ dir, manifest: await readManifest(rootDir, dir) })),
  );
  const others = all.filter(({ dir }) => !published.includes(dir));
  const unpublished = new Set(others.map(({ manifest }) => manifest.name));
  const errors = await Promise.all(
    PUBLISHED_PACKAGES.map(async (dir) =>
      manifestErrors(dir, await readManifest(rootDir, dir), info.version, unpublished),
    ),
  );
  const unlisted = others
    .filter(({ manifest }) => manifest.private !== true)
    .map(({ dir }) => `packages/${dir}: is not private and not in PUBLISHED_PACKAGES. Add it there or make it private.`);
  const code = declaredVersion(await readFile(join(rootDir, VERSION_FILE), "utf8"));
  const codeErrors =
    code === info.version ? [] : [`${VERSION_FILE}: FACTA_VERSION is ${code}, but the tag says ${info.version}.`];
  return [...errors.flat(), ...unlisted, ...codeErrors];
}

/** An older release would move npm's and the image's "latest" back. */
function olderVersionErrors(version: string, tags: readonly string[]): string[] {
  const newer = blockingTag(version, tags);
  if (newer === null) return [];
  return [
    `The tag ${newer} is newer than ${version}, and an older release would move "latest" backwards. ` +
      `Tag a higher version, or delete ${newer} if nothing was released from it.`,
  ];
}

/** Everything the repository itself can get wrong for this release. */
export async function releaseErrors(
  rootDir: string,
  info: ReleaseInfo,
  changelog: string,
  tags: readonly string[],
): Promise<string[]> {
  const missing = changelogSection(changelog, info.version) === null ? [missingSection(info.version)] : [];
  return [...(await verifyManifests(rootDir, info)), ...missing, ...olderVersionErrors(info.version, tags)];
}

async function main(args: readonly string[]): Promise<void> {
  const [tag, ...rest] = args;
  if (tag === undefined || rest.length > 0) throw new Error("Usage: bun run release:verify <tag>");
  const info = parseTag(tag);
  const errors = await releaseErrors(ROOT_DIR, info, await readChangelog(ROOT_DIR), readReleaseTags(ROOT_DIR));
  if (errors.length > 0) throw new Error(errors.join("\n"));
  console.log(`version=${info.version}\nnpm-tag=${info.npmTag}\nprerelease=${String(info.prerelease)}`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
