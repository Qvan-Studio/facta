import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { factaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";
import { ensureToken } from "../../src/home/token.ts";
import { isAlive } from "./process.ts";
import { stopSpawnedDaemon } from "./stop-spawned-daemon.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/main.ts");

it("stops a daemon that is still starting when the cleanup begins", async () => {
  const home = await mkdtemp(join(tmpdir(), "f-"));
  const paths = factaPaths({ FACTA_HOME: home });
  await ensurePrivateDir(paths.home);
  await ensureToken(paths);
  const child = spawn(process.execPath, [MAIN, "daemon"], { env: { ...process.env, FACTA_HOME: home }, stdio: "ignore" });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    await stopSpawnedDaemon(paths); // at once: nothing is listening yet
    expect(isAlive(child.pid ?? 0)).toBe(false);
  } finally {
    child.kill("SIGKILL");
    await exited;
    await rm(home, { recursive: true, force: true });
  }
}, 40_000);
