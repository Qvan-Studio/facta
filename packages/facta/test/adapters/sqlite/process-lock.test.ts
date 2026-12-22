import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { acquireProcessLock, LockHeldError } from "../../../src/adapters/sqlite/process-lock.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "../../fixtures/hold-lock.ts");

describe("acquireProcessLock", () => {
  const makeDir = useTempDirs();
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
  });

  async function holdInChild(lockPath: string): Promise<ChildProcess> {
    const child = spawn(process.execPath, [FIXTURE, lockPath], { stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => void (stderr += chunk.toString()));
    await new Promise<void>((resolve, reject) => {
      child.stdout?.on("data", (chunk: Buffer) => chunk.toString().includes("ready") && resolve());
      child.on("exit", (code) => reject(new Error(`fixture exited with ${code}: ${stderr}`)));
    });
    return child;
  }

  it("rejects a second acquire in the same process with LockHeldError", async () => {
    const path = join(await makeDir(), "daemon.lock");
    const lock = acquireProcessLock(path);
    expect(() => acquireProcessLock(path)).toThrow(LockHeldError);
    lock.release();
  });

  it("can be acquired again after release, and release is idempotent", async () => {
    const path = join(await makeDir(), "daemon.lock");
    const first = acquireProcessLock(path);
    first.release();
    first.release();
    const second = acquireProcessLock(path);
    second.release();
  });

  it("is refused while another process holds it, and free the moment that process is killed", async () => {
    const path = join(await makeDir(), "daemon.lock");
    const child = await holdInChild(path);
    expect(() => acquireProcessLock(path)).toThrow(LockHeldError);
    const exited = new Promise((resolve) => child.on("exit", resolve));
    // SIGKILL on POSIX; child.kill() ends the process on Windows. Either way no cleanup runs.
    child.kill(process.platform === "win32" ? undefined : "SIGKILL");
    await exited;
    const lock = acquireProcessLock(path);
    lock.release();
  });

  it("does not turn other failures into LockHeldError", async () => {
    const dir = await makeDir();
    expect(() => acquireProcessLock(join(dir, "missing", "daemon.lock"))).not.toThrow(LockHeldError);
    expect(() => acquireProcessLock(join(dir, "missing", "daemon.lock"))).toThrow();
  });
});
