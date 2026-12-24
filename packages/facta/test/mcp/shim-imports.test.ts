import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { removeSpawnedHome } from "../helpers/process.ts";

/*
 * A shim runs from `versions/<v>`, which a later upgrade prunes: what it needs to start a daemon
 * must be in memory by then. This records what the real entry point loads when it starts.
 */

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/main.ts");

const RECORD = `
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
registerHooks({ load(url, context, next) { appendFileSync(process.env.LOADED_FILE, url + "\\n"); return next(url, context); } });
`;

describe("what the shim loads at start", () => {
  const homes: string[] = [];
  afterEach(async () => {
    await Promise.all(homes.splice(0).map(removeSpawnedHome));
  });

  it("has the service code, and no adapter or composition root", async () => {
    // No token in this home: the shim starts no daemon and asks no service manager.
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    const hook = join(home, "record.mjs");
    const loadedFile = join(home, "loaded.txt");
    await writeFile(hook, RECORD);
    const env = { ...process.env, HOME: home, USERPROFILE: home, FACTA_HOME: join(home, "fh"), LOADED_FILE: loadedFile };
    const child = spawn(process.execPath, ["--import", pathToFileURL(hook).href, MAIN, "mcp"], { env, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end();
    expect(await new Promise((resolve) => child.once("close", resolve))).toBe(0);
    const loaded = await readFile(loadedFile, "utf8");
    expect(loaded).toContain("/src/cli/service/launchd.ts");
    expect(loaded).toContain("/src/cli/daemon-control.ts");
    expect(loaded).not.toContain("/src/adapters/");
    expect(loaded).not.toContain("/src/cli/wire.ts");
  });
});
