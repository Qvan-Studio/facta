// `bun run release:notes <version>`: that version's section of CHANGELOG.md (Keep a Changelog).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ROOT_DIR } from "./packages.ts";

const SECTION_HEADING = /^## \[([^\]]+)\]/;
const ENDS_SECTION = /^(## |\[[^\]]+\]: )/; // the next section, or the link definitions

/** The text under `## [version]`, or null when there is no such section or it is empty. */
export function changelogSection(changelog: string, version: string): string | null {
  if (version === "Unreleased") return null;
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => SECTION_HEADING.exec(line)?.[1] === version);
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => ENDS_SECTION.test(line));
  const body = rest.slice(0, end === -1 ? rest.length : end).join("\n").trim();
  return body === "" ? null : body;
}

export const readChangelog = (rootDir: string): Promise<string> => readFile(join(rootDir, "CHANGELOG.md"), "utf8");

export const missingSection = (version: string): string =>
  `CHANGELOG.md has no section for ${version}. Add "## [${version}] - YYYY-MM-DD" with its changes.`;

async function main(args: readonly string[]): Promise<void> {
  const [version, ...rest] = args;
  if (version === undefined || rest.length > 0) throw new Error("Usage: bun run release:notes <version>");
  const section = changelogSection(await readChangelog(ROOT_DIR), version);
  if (section === null) throw new Error(missingSection(version));
  console.log(section);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
