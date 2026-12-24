import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { entryIn, nodeIn } from "../../src/home/install-paths.ts";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { spawnDetachedDaemon } from "../../src/mcp/autostart.ts";
import { isAlive, removeSpawnedHome, waitUntil } from "../helpers/process.ts";

/** Stands in for the daemon: reports which script ran (renamed into place) and exits. */
const fakeEntry = (label: string, report: string): string =>
  `const fs = require("node:fs");
const report = ${JSON.stringify(report)};
fs.writeFileSync(report + ".tmp", JSON.stringify({ label: ${JSON.stringify(label)}, node: process.argv0, pid: process.pid, args: process.argv.slice(2) }));
fs.renameSync(report + ".tmp", report);
`;

describe("spawnDetachedDaemon picks the entry to run", () => {
  let home = "";
  let paths: FactaPaths;
  let report = "";
  const argv1 = process.argv[1];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "f-"));
    paths = factaPaths({ FACTA_HOME: home });
    report = join(home, "report.json");
    const own = join(home, "own-entry.cjs");
    await writeFile(own, fakeEntry("own", report));
    process.argv[1] = own;
  });
  afterEach(async () => {
    process.argv[1] = argv1 as string;
    await removeSpawnedHome(home);
  });

  async function installEntry(complete: boolean): Promise<void> {
    const current = join(home, "current");
    await mkdir(join(entryIn(current), ".."), { recursive: true });
    // The entry has a .js name and no package.json above it, so Node runs it as CommonJS.
    await writeFile(entryIn(current), fakeEntry("installed", report));
    if (complete) await writeFile(join(current, ".complete"), "");
  }

  async function spawned(): Promise<{ label: string; node: string; args: string[] }> {
    spawnDetachedDaemon(paths);
    const result = await vi.waitFor(
      async () => JSON.parse(await readFile(report, "utf8")) as { label: string; node: string; pid: number; args: string[] },
      { timeout: 15_000, interval: 50 },
    );
    expect(await waitUntil(() => !isAlive(result.pid), 10_000)).toBe(true);
    return result;
  }
  const daemonArgs = process.platform === "win32" ? ["daemon", "--detach"] : ["daemon"];

  it("runs the installed copy when current is complete", async () => {
    await installEntry(true);
    expect(await spawned()).toMatchObject({ label: "installed", args: daemonArgs });
  }, 30_000);

  // A link to the running Node stands in for Facta's copy. Linking a file needs rights on Windows.
  it.runIf(process.platform !== "win32")("starts it with the installed Node when there is one", async () => {
    await installEntry(true);
    const node = nodeIn(join(home, "current"));
    await mkdir(join(node, ".."), { recursive: true });
    await symlink(process.execPath, node);
    expect(await spawned()).toMatchObject({ label: "installed", node });
  }, 30_000);

  it("starts it with its own Node when the installed version has none", async () => {
    await installEntry(true);
    expect(await spawned()).toMatchObject({ label: "installed", node: process.execPath });
  }, 30_000);

  it.each([
    ["nothing is installed", false],
    ["current is not complete", true],
  ])("runs its own entry when %s", async (_name, halfInstalled) => {
    if (halfInstalled) await installEntry(false);
    expect(await spawned()).toMatchObject({ label: "own", args: daemonArgs });
  }, 30_000);
});
