// The release tags of the repository, and whether one of them stops a new release.
import { execFileSync } from "node:child_process";
import { isReleaseVersion } from "./set-version.ts";
import { compareVersions } from "./version-order.ts";

const isReleaseTag = (tag: string): boolean => tag.startsWith("v") && isReleaseVersion(tag.slice(1));
const isPrerelease = (version: string): boolean => version.includes("-");

/** The newest tag that stops this release, or null. A final version looks at final tags only. */
export function blockingTag(version: string, tags: readonly string[]): string | null {
  const newer = tags
    .filter(isReleaseTag)
    .filter((tag) => isPrerelease(version) || !isPrerelease(tag))
    .filter((tag) => compareVersions(tag.slice(1), version) > 0);
  return newer.reduce<string | null>(
    (highest, tag) => (highest === null || compareVersions(tag.slice(1), highest.slice(1)) > 0 ? tag : highest),
    null,
  );
}

/** Every v* tag of the repository. Throws when git fails. */
export function readReleaseTags(rootDir: string): string[] {
  try {
    // --no-column: a `column.tag` setting would put several tags on one line.
    const output = execFileSync("git", ["tag", "--list", "--no-column", "v*"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return output.split("\n").filter((line) => line !== "");
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read the release tags: ${reason.trim()}`, { cause: error });
  }
}
