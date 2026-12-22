import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { factaPaths } from "../../src/home/paths.ts";
import { readToken } from "../../src/home/token.ts";
import { connectDaemon } from "../../src/ipc/client.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/main.ts");
const WAIT_MS = 15_000;

describe("facta daemon --detach", () => {
  const homes: string[] = [];
  const children: ChildProcess[] = [];
  afterEach(async () => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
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
    const { exited } = run(home);
    expect(await exited).toBe(0);

    const deadline = Date.now() + WAIT_MS;
    let status: { pid: number } | null = null;
    while (status === null && Date.now() < deadline) {
      try {
        const token = await readToken(paths);
        const client = await connectDaemon({ socketPath: paths.socket, token: token ?? "" });
        status = await client.call("daemon.status", {});
        await client.call("daemon.shutdown", {});
        client.close();
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    expect(status).not.toBeNull();
    expect(status?.pid).not.toBe(process.pid);
  });
});
