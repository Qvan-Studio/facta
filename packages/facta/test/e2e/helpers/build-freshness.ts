import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/* The test installs the build output, so a source changed after the build would not be tested. */

const PACKAGES = ["facta", "protocol", "relay"] as const;
/** Written last by `bun run build`, and anew by every build. */
const BUNDLE = "packages/facta/dist/hook-bundle.js";

async function newestIn(dir: string): Promise<number> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const times = entries.filter((entry) => entry.isFile()).map(async (entry) => (await stat(join(entry.parentPath, entry.name))).mtimeMs);
  return (await Promise.all(times)).reduce((newest, time) => Math.max(newest, time), 0);
}

/** `isCI`: CI always builds first, and a checkout sets all times, so only the build's presence is checked there. */
export async function assertBuilt(repo: string, isCI: boolean): Promise<void> {
  const built = await stat(join(repo, BUNDLE)).catch(() => {
    throw new Error("packages/facta is not built: run bun run build first");
  });
  if (isCI) return;
  const newest = await Promise.all(PACKAGES.map((name) => newestIn(join(repo, "packages", name, "src"))));
  if (Math.max(...newest) > built.mtimeMs) throw new Error("a source is newer than the build: run bun run build first");
}
