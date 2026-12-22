import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readDaemonInfo } from "../../src/home/daemon-info.ts";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { readToken } from "../../src/home/token.ts";
import { connectDaemon } from "../../src/ipc/client.ts";
import { removeSpawnedHome } from "../helpers/process.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/main.ts");
const WAIT_MS = 15_000;

interface Child {
  process: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<number | null>;
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/** The real entry point, run by Node itself (it strips the types), with its own temp home. The model is never installed there. */
describe("facta daemon (process level)", () => {
  const children: ChildProcess[] = [];
  const homes: string[] = [];
  afterEach(async () => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    await Promise.all(homes.splice(0).map(removeSpawnedHome));
  });

  function run(home: string, args: string[]): Child {
    const child = spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, FACTA_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => void (stdout += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => void (stderr += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    return { process: child, stdout: () => stdout, stderr: () => stderr, exited };
  }

  async function waitForInfo(paths: FactaPaths, child: Child): Promise<number> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      const info = await readDaemonInfo(paths);
      if (info !== null) return info.pid;
      if (child.process.exitCode !== null) throw new Error(`daemon exited early: ${child.stderr()}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`daemon.json never appeared: ${child.stderr()}`);
  }

  it("starts without the model, serves daemon.status, refuses a second instance with 75, and stops cleanly", async () => {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    const paths = factaPaths({ FACTA_HOME: home });
    const first = run(home, ["daemon"]);
    const pid = await waitForInfo(paths, first);
    expect(pid).toBe(first.process.pid);

    const token = await readToken(paths);
    expect(token).not.toBeNull();
    const client = await connectDaemon({ socketPath: paths.socket, token: token ?? "" });
    try {
      expect(await client.call("daemon.status", {})).toMatchObject({ pid, httpPort: expect.any(Number) as number, protocolVersion: "1.0" });
    } finally {
      client.close();
    }

    const second = run(home, ["daemon"]);
    expect(await second.exited).toBe(75);
    expect(second.stderr()).toContain(`Facta daemon is already running (pid ${pid})`);
    expect(second.stdout()).toBe("");

    if (process.platform === "win32") {
      const again = await connectDaemon({ socketPath: paths.socket, token: token ?? "" });
      await again.call("daemon.shutdown", {});
      again.close();
    } else {
      first.process.kill("SIGTERM");
    }
    expect(await first.exited).toBe(0);
    expect(await exists(paths.daemonInfo)).toBe(false);
    if (process.platform !== "win32") expect(await exists(paths.socket)).toBe(false);
    expect(first.stdout()).toBe("");
  });

  it("starts at once after the first daemon was killed with SIGKILL", async () => {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    const paths = factaPaths({ FACTA_HOME: home });
    const first = run(home, ["daemon"]);
    await waitForInfo(paths, first);
    first.process.kill("SIGKILL");
    await first.exited;

    const second = run(home, ["daemon"]);
    // The stale daemon.json names the dead pid until the new daemon rewrites it.
    const deadline = Date.now() + WAIT_MS;
    let pid = 0;
    while (Date.now() < deadline && pid !== second.process.pid) {
      pid = (await readDaemonInfo(paths))?.pid ?? 0;
      if (second.process.exitCode !== null) throw new Error(`second daemon exited: ${second.stderr()}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(pid).toBe(second.process.pid);
    second.process.kill(process.platform === "win32" ? undefined : "SIGTERM");
    await second.exited;
  });

  it("exits 2 with usage on stderr for an unknown command or none", async () => {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    const unknown = run(home, ["nope"]);
    expect(await unknown.exited).toBe(2);
    expect(unknown.stderr()).toContain("Usage: facta");
    const none = run(home, []);
    expect(await none.exited).toBe(2);
    expect(unknown.stdout()).toBe("");
  });

  it("rejects flags the daemon command does not take", async () => {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    const child = run(home, ["daemon", "--nope"]);
    expect(await child.exited).toBe(2);
    expect(await exists(join(home, "daemon.json"))).toBe(false);
  });

  it("applies config.json's logLevel to the daemon log", async () => {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    const paths = factaPaths({ FACTA_HOME: home });
    await writeFile(join(home, "config.json"), JSON.stringify({ logLevel: "error" }));
    const child = run(home, ["daemon"]);
    await waitForInfo(paths, child);
    const token = (await readToken(paths)) ?? "";
    const client = await connectDaemon({ socketPath: paths.socket, token });
    await client.call("daemon.shutdown", {});
    client.close();
    expect(await child.exited).toBe(0);

    // Nothing at warn or above happened, so the file may not exist at all.
    const levels = (await readFile(paths.daemonLog, "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => (JSON.parse(line) as { level: string }).level);
    expect(levels.filter((level) => level === "info" || level === "debug")).toEqual([]);
  });

  it("exits 1 with the problem on stderr when config.json is invalid, and leaves no daemon.json", async () => {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    await writeFile(join(home, "config.json"), JSON.stringify({ logLevel: "loud" }));
    const child = run(home, ["daemon"]);
    expect(await child.exited).toBe(1);
    expect(child.stderr()).toContain("config.json is invalid at: logLevel");
    expect(child.stdout()).toBe("");
    expect(await exists(join(home, "daemon.json"))).toBe(false);
  });
});
