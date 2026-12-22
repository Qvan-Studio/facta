import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireProcessLock, type ProcessLock } from "../../src/adapters/sqlite/process-lock.ts";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";
import { ensureToken } from "../../src/home/token.ts";
import { DaemonConnectionClosedError, DaemonConnectionError, type DaemonClient } from "../../src/ipc/client.ts";
import {
  connectToDaemon,
  DaemonUnavailableError,
  ensureDaemon,
  ShimStoppedError,
  type EnsureDaemonOptions,
} from "../../src/mcp/autostart.ts";
import { removeSpawnedHome } from "../helpers/process.ts";
import { STOP_SPAWNED_DAEMON_TIMEOUT_MS, stopSpawnedDaemon } from "../helpers/stop-spawned-daemon.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/main.ts");
const FAKE_CLIENT: DaemonClient = { call: () => Promise.reject(new Error("unused")), close: () => undefined, closed: false };
const refused = (): DaemonConnectionError => new DaemonConnectionError("Cannot connect to the Facta daemon (ECONNREFUSED)");

let home = "";
let paths: FactaPaths;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "f-"));
  paths = factaPaths({ FACTA_HOME: home });
  await ensurePrivateDir(paths.home);
  await ensureToken(paths);
});

describe("ensureDaemon starting the daemon again", () => {
  afterEach(async () => {
    await removeSpawnedHome(home);
  });

  /** A scripted clock; `attempt` answers each connection attempt and may advance it. */
  function scripted(attempt: (state: { clock: number; spawnedAt: number[] }) => Error | null) {
    const state = { clock: 0, spawnedAt: [] as number[] };
    const options: EnsureDaemonOptions = {
      paths,
      connect: () => {
        const error = attempt(state);
        return error === null ? Promise.resolve(FAKE_CLIENT) : Promise.reject(error);
      },
      spawnDaemon: () => void state.spawnedAt.push(state.clock),
      sleep: (ms) => Promise.resolve(void (state.clock += ms)),
      now: () => state.clock,
    };
    const failure = (extra: Partial<EnsureDaemonOptions> = {}): Promise<unknown> =>
      ensureDaemon({ ...options, ...extra }).catch((e: unknown) => e);
    return { state, options, failure };
  }

  it("succeeds with the second daemon when the first was started while the old one still held its lock", async () => {
    const { state, options } = scripted(({ clock, spawnedAt }) => {
      if (clock < 600) return new DaemonConnectionClosedError();
      return spawnedAt.some((at) => at >= 1_500) ? null : refused();
    });
    expect(await ensureDaemon(options)).toBe(FAKE_CLIENT);
    expect(state.spawnedAt).toEqual([600, 1_600]);
  });

  it("starts one a second until the deadline while nothing answers", async () => {
    const { state, failure } = scripted(refused);
    expect(await failure()).toBeInstanceOf(DaemonUnavailableError);
    expect(state.spawnedAt).toEqual([0, 1_000, 2_000, 3_000, 4_000]);
  });

  it("measures that second on the clock, not by counting polls", async () => {
    const { state, failure } = scripted((current) => {
      current.clock += 600; // a slow connection attempt
      return refused();
    });
    await failure();
    expect(state.spawnedAt).toEqual([600, 2_000, 3_400, 4_800]);
  });

  it("never starts one while another shim holds the spawn lock", async () => {
    await writeFile(join(paths.home, "daemon.spawn.lock"), "");
    const { state, failure } = scripted(refused);
    expect(await failure()).toBeInstanceOf(DaemonUnavailableError);
    expect(state.spawnedAt).toEqual([]);
  });

  it("never starts one after startService started it", async () => {
    const { state, failure } = scripted(refused);
    expect(await failure({ startService: () => Promise.resolve(true) })).toBeInstanceOf(DaemonUnavailableError);
    expect(state.spawnedAt).toEqual([]);
  });

  it("starts nothing more once the shim stops, even when a new start is due", async () => {
    const controller = new AbortController();
    const { state, failure } = scripted(({ clock }) => {
      if (clock >= 1_000) controller.abort();
      return refused();
    });
    expect(await failure({ signal: controller.signal })).toBeInstanceOf(ShimStoppedError);
    expect(state.spawnedAt).toEqual([0]);
    expect(existsSync(join(paths.home, "daemon.spawn.lock"))).toBe(false);
  });
});

/** The daemon releases its lock after it stops listening. Here the test is that old daemon. */
describe("ensureDaemon while a stopping daemon still holds the lock", () => {
  const HOLD_LOCK_MS = 1_500;
  /** Far above the 5 s default: real daemons must start, on a loaded machine too. */
  const CONNECT_WITHIN_MS = 30_000;
  const daemons: { child: ChildProcess; exited: Promise<number | null> }[] = [];
  let lock: ProcessLock | undefined;
  afterEach(async () => {
    // Only a failed test leaves any of these running.
    for (const { child } of daemons) child.kill("SIGKILL");
    await Promise.all(daemons.splice(0).map((d) => d.exited));
    lock?.release();
    await removeSpawnedHome(home);
  });

  function spawnRealDaemon(): void {
    const child = spawn(process.execPath, [MAIN, "daemon"], {
      env: { ...process.env, FACTA_HOME: home },
      stdio: "ignore",
      windowsHide: true,
    });
    daemons.push({ child, exited: new Promise((resolve) => child.once("exit", resolve)) });
  }

  it("starts the daemon again and connects once the lock is free", async () => {
    const held = acquireProcessLock(paths.lock);
    lock = held;
    const holdTime = new Promise((resolve) => setTimeout(resolve, HOLD_LOCK_MS));
    const spawnDaemon = (): void => {
      spawnRealDaemon();
      // Not before the first daemon has given up, however slowly it started: it must lose the race.
      if (daemons.length === 1) void Promise.all([daemons[0]?.exited, holdTime]).then(() => held.release());
    };
    const client = await ensureDaemon({ paths, connect: () => connectToDaemon(paths), spawnDaemon, timeoutMs: CONNECT_WITHIN_MS });
    const { pid } = await client.call("daemon.status", {});
    client.close();
    expect(await daemons[0]?.exited).toBe(75);
    // The others exit by themselves. Wait for them first: one still starting could outlive the shutdown.
    const extras = daemons.filter((d) => d.child.pid !== pid);
    expect(await Promise.all(extras.map((d) => d.exited))).toEqual(extras.map(() => 75));
    expect(await stopSpawnedDaemon(paths)).toBe(pid);
  }, CONNECT_WITHIN_MS + STOP_SPAWNED_DAEMON_TIMEOUT_MS);
});
