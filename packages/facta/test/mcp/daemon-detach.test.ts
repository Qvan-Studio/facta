import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { factaPaths } from "../../src/home/paths.ts";
import { removeSpawnedHome } from "../helpers/process.ts";
import { STOP_SPAWNED_DAEMON_TIMEOUT_MS, stopSpawnedDaemon } from "../helpers/stop-spawned-daemon.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/main.ts");

describe("facta daemon --detach", () => {
  const homes: string[] = [];
  const children: ChildProcess[] = [];
  afterEach(async () => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    await Promise.all(homes.splice(0).map(removeSpawnedHome));
  });

  function run(home: string): { child: ChildProcess; exited: Promise<number | null>; stderr: () => string } {
    const child = spawn(process.execPath, [MAIN, "daemon", "--detach"], {
      env: { ...process.env, FACTA_HOME: home },
      stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(child);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => void (stderr += chunk.toString()));
    return { child, exited: new Promise((resolve) => child.once("exit", resolve)), stderr: () => stderr };
  }

  it.runIf(process.platform !== "win32")("is a usage error outside Windows", async () => {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    const { exited, stderr } = run(home);
    expect(await exited).toBe(2);
    expect(stderr()).toContain("--detach");
  });

  it.runIf(process.platform === "win32")("starts the daemon detached and exits 0 at once", async () => {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    const paths = factaPaths({ FACTA_HOME: home });
    const { child, exited } = run(home);
    expect(await exited).toBe(0);
    // The daemon answers after the command that started it is gone; stopping it also cleans up.
    const daemonPid = await stopSpawnedDaemon(paths);
    expect([process.pid, child.pid]).not.toContain(daemonPid);
  }, STOP_SPAWNED_DAEMON_TIMEOUT_MS);
});
