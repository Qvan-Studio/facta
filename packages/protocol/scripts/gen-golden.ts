/*
 * Generates test/golden/*.json and MANIFEST.sha256.
 *
 *   bun run --cwd packages/protocol golden:generate [--force]
 *
 * The files are frozen (see README.md): this script refuses to overwrite an existing file unless
 * --force is passed. Everything it writes is made up; seeds are fixed low-entropy test values.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { goldenCanonical } from "./golden-canonical.ts";
import { goldenHeaders, goldenInvalidHeaders } from "./golden-headers.ts";
import { goldenKeys } from "./golden-keys.ts";
import { goldenRequests } from "./golden-requests.ts";
import { goldenMerkle, goldenSnapshotManifest } from "./golden-snapshot.ts";
import { goldenTrust } from "./golden-trust.ts";

const GOLDEN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../test/golden");
const MANIFEST = "MANIFEST.sha256";

function render(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function main(): void {
  const force = process.argv.includes("--force");
  const files: Record<string, string> = {
    "keys.json": render(goldenKeys()),
    "canonical.json": render(goldenCanonical()),
    "headers.json": render(goldenHeaders()),
    "invalid-headers.json": render(goldenInvalidHeaders()),
    "requests.json": render(goldenRequests()),
    "trust.json": render(goldenTrust()),
    "merkle.json": render(goldenMerkle()),
    "snapshot-manifest.json": render(goldenSnapshotManifest()),
  };
  const existing = [...Object.keys(files), MANIFEST].filter((name) => existsSync(resolve(GOLDEN_DIR, name)));
  if (existing.length > 0 && !force) {
    process.stderr.write(`refusing to overwrite golden files (pass --force): ${existing.join(", ")}\n`);
    process.exit(1);
  }
  mkdirSync(GOLDEN_DIR, { recursive: true });
  const manifest = Object.entries(files).map(([name, text]) => `${createHash("sha256").update(text).digest("hex")}  ${name}\n`);
  for (const [name, text] of Object.entries(files)) writeFileSync(resolve(GOLDEN_DIR, name), text);
  writeFileSync(resolve(GOLDEN_DIR, MANIFEST), manifest.join(""));
  process.stdout.write(`wrote ${Object.keys(files).length} golden files and ${MANIFEST}\n`);
}

main();
