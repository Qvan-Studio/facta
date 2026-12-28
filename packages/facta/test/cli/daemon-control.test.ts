import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serviceDaemon } from "../../src/cli/daemon-control.ts";
import { daemonControl } from "../../src/cli/device-wire.ts";
import { writeDaemonInfo } from "../../src/home/daemon-info.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";
import { ensureToken } from "../../src/home/token.ts";
import { encodeFrame } from "../../src/ipc/framing.ts";
import { resultResponse } from "../../src/ipc/jsonrpc.ts";
import { FakeDaemon, type Reply } from "../helpers/fake-daemon.ts";
import { isAlive } from "../helpers/process.ts";

describe("what a service manager asks of the daemon", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** A home with a scripted daemon whose pid is a process of this test's. */
  async function world(onShutdown: (child: ChildProcess) => void) {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const paths = factaPaths({ FACTA_HOME: home });
    await ensurePrivateDir(paths.home);
    const token = await ensureToken(paths);
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    cleanups.push(async () => void child.kill("SIGKILL"));
    const onMethod: Reply = (request, socket) => {
      socket.write(encodeFrame(resultResponse(request.id, { ok: true })));
      onShutdown(child);
    };
    const daemon = new FakeDaemon({ token, socketPath: paths.socket, onMethod });
    const info = { pid: child.pid as number, httpPort: null, protocolVersion: "1.0", daemonVersion: "0.1.0" };
    await writeDaemonInfo(paths, { ...info, socketPath: paths.socket, startedAt: "2026-12-15T10:00:00.000Z" });
    return { paths, daemon, child };
  }

  it("says whether a daemon answers", async () => {
    const { paths, daemon } = await world(() => undefined);
    expect(await serviceDaemon(paths).answers()).toBe(false);
    await daemon.start();
    cleanups.push(() => daemon.stop());
    expect(await serviceDaemon(paths).answers()).toBe(true);
  });

  it("waits for the daemon's process to exit after the shutdown", async () => {
    const { paths, daemon, child } = await world((running) => setTimeout(() => running.kill("SIGKILL"), 300));
    await daemon.start();
    cleanups.push(() => daemon.stop());
    await serviceDaemon(paths).shutdownAndWait(5_000);
    expect(isAlive(child.pid as number)).toBe(false);
    expect(daemon.received.at(-1)?.method).toBe("daemon.shutdown");
  });

  it("fails when the process stays", async () => {
    const { paths, daemon } = await world(() => undefined);
    await daemon.start();
    cleanups.push(() => daemon.stop());
    await expect(serviceDaemon(paths).shutdownAndWait(200)).rejects.toThrow("did not exit");
  });

  it("says which daemon to stop, and nothing of its advice, when it refuses this version", async () => {
    const { paths, child } = await world(() => undefined);
    const refusing = new FakeDaemon({ mismatch: true, token: await ensureToken(paths), socketPath: paths.socket });
    await refusing.start();
    cleanups.push(() => refusing.stop());
    const stopped = serviceDaemon(paths).shutdownAndWait(5_000);
    await expect(stopped).rejects.toThrow(`(pid ${child.pid})`);
    await expect(stopped).rejects.not.toThrow("facta upgrade");
  });

  it("tells a device command whether there was a daemon to stop", async () => {
    const { paths, daemon } = await world((running) => running.kill("SIGKILL"));
    expect(await daemonControl(paths).stop(5_000)).toBe(false);
    await daemon.start();
    cleanups.push(() => daemon.stop());
    expect(await daemonControl(paths).stop(5_000)).toBe(true);
  });

  // The limit is the check: waiting out the 5 s it is given must fail here.
  it("returns at once when no daemon runs", { timeout: 5_000 }, async () => {
    const { paths } = await world(() => undefined);
    await expect(serviceDaemon(paths).shutdownAndWait(5_000)).resolves.toBeUndefined();
  });
});
