import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";
import { ensureToken } from "../../src/home/token.ts";
import { DaemonCallError, DaemonConnectionClosedError, DaemonConnectionError, type DaemonClient } from "../../src/ipc/client.ts";
import { JsonRpcCode } from "../../src/ipc/jsonrpc.ts";
import {
  daemonEnv,
  DaemonUnavailableError,
  ensureDaemon,
  isUnreachable,
  SetupRequiredError,
  ShimStoppedError,
  connectToDaemon,
  type EnsureDaemonOptions,
} from "../../src/mcp/autostart.ts";
import { startTestDaemon, type TestDaemon } from "../helpers/test-daemon.ts";

const FAKE_CLIENT: DaemonClient = { call: () => Promise.reject(new Error("unused")), close: () => undefined, closed: false, daemonVersion: "0.1.0" };
const refused = (): DaemonConnectionError => new DaemonConnectionError("Cannot connect to the Facta daemon (ECONNREFUSED)");

describe("isUnreachable", () => {
  it.each(["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE"])("is true for a connect failure with %s", (code) => {
    expect(isUnreachable(new DaemonConnectionError(`Cannot connect to the Facta daemon (${code})`))).toBe(true);
    expect(isUnreachable(new DaemonConnectionError(`Connection error (${code})`))).toBe(true);
  });

  it("looks through wrappers: a raw errno error and an error cause", () => {
    expect(isUnreachable(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe(true);
    expect(isUnreachable(new Error("wrapped", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) }))).toBe(true);
  });

  it("is false for other failures", () => {
    expect(isUnreachable(new DaemonConnectionError("Cannot connect to the Facta daemon (EACCES)"))).toBe(false);
    expect(isUnreachable(new DaemonConnectionError("The server sent an invalid hello reply"))).toBe(false);
    expect(isUnreachable(new DaemonCallError(JsonRpcCode.protocolMismatch, "mismatch"))).toBe(false);
    expect(isUnreachable("ENOENT")).toBe(false);
  });
});

describe("ensureDaemon while the old daemon is stopping", () => {
  let home = "";
  let paths: FactaPaths;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "f-"));
    paths = factaPaths({ FACTA_HOME: home });
    await ensurePrivateDir(paths.home);
    await ensureToken(paths);
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  /** `connect` fails with `failure(attempt, clock)` until it returns null. */
  function scripted(failure: (attempt: number, clock: number) => Error | null) {
    const state = { attempts: 0, spawns: 0, clock: 0 };
    const options: EnsureDaemonOptions = {
      paths,
      connect: () => {
        const error = failure(++state.attempts, state.clock);
        return error === null ? Promise.resolve(FAKE_CLIENT) : Promise.reject(error);
      },
      spawnDaemon: () => void (state.spawns += 1),
      sleep: (ms) => Promise.resolve(void (state.clock += ms)),
      now: () => state.clock,
      timeoutMs: 5_000,
      pollMs: 100,
    };
    return { state, options };
  }

  it("waits until nothing is listening, then starts one daemon", async () => {
    const failures = [new DaemonConnectionClosedError(), new DaemonConnectionClosedError(), refused()];
    const { state, options } = scripted((attempt) => failures[attempt - 1] ?? null);
    expect(await ensureDaemon(options)).toBe(FAKE_CLIENT);
    expect(state.spawns).toBe(1);
    expect(state.attempts).toBe(4);
  });

  it("uses a daemon that answers after the connection closed, without starting one", async () => {
    const { state, options } = scripted((attempt) => (attempt <= 2 ? new DaemonConnectionClosedError() : null));
    expect(await ensureDaemon(options)).toBe(FAKE_CLIENT);
    expect(state.spawns).toBe(0);
    expect(state.clock).toBe(200);
  });

  it("gives up at the deadline and never starts a daemon while the connection keeps closing", async () => {
    const { state, options } = scripted(() => new DaemonConnectionClosedError());
    const error = await ensureDaemon(options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonUnavailableError);
    expect(state.spawns).toBe(0);
    expect(state.clock).toBe(5_000);
  });

  it("uses one deadline for the wait and the start", async () => {
    const { state, options } = scripted((_attempt, clock) => (clock < 4_000 ? new DaemonConnectionClosedError() : refused()));
    const error = await ensureDaemon(options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonUnavailableError);
    expect(state.spawns).toBe(1);
    expect(state.clock).toBe(5_000);
  });

  it.each([
    "The server on the Facta socket failed the token proof; no request was sent to it",
    "The Facta daemon did not complete the handshake within 5000 ms",
  ])("fails at once, without starting a daemon: %s", async (message) => {
    const failure = new DaemonConnectionError(message);
    const { state, options } = scripted(() => failure);
    expect(await ensureDaemon(options).catch((e: unknown) => e)).toBe(failure);
    expect(state).toEqual({ attempts: 1, spawns: 0, clock: 0 });
  });

  it("fails at once, without starting a daemon, when the daemon has too many connections", async () => {
    const failure = new DaemonCallError(JsonRpcCode.unavailable, "too many open connections");
    const { state, options } = scripted(() => failure);
    expect(await ensureDaemon(options).catch((e: unknown) => e)).toBe(failure);
    expect(state).toEqual({ attempts: 1, spawns: 0, clock: 0 });
  });

  it("rejects at once when the shim stops while it waits, with no lock and no spawn", async () => {
    const controller = new AbortController();
    const { state, options } = scripted(() => new DaemonConnectionClosedError());
    let onSleep = (): void => undefined;
    const sleeping = new Promise<void>((resolve) => (onSleep = resolve));
    // This sleep never ends, so only the abort can settle the call.
    const sleep = (): Promise<void> => (onSleep(), new Promise<void>(() => undefined));
    const result = ensureDaemon({ ...options, sleep, signal: controller.signal }).catch((e: unknown) => e);
    await sleeping;
    controller.abort();
    expect(await result).toBeInstanceOf(ShimStoppedError);
    expect(state.spawns).toBe(0);
    expect(existsSync(join(paths.home, "daemon.spawn.lock"))).toBe(false);
  });

  it("does not count a closed connection as 'nothing is listening'", () => {
    expect(isUnreachable(new DaemonConnectionClosedError())).toBe(false);
  });

  it("succeeds against real sockets: the old server closes twice and goes away", async () => {
    let closed = 0;
    const stopping = createServer((socket) => {
      socket.on("error", () => undefined);
      // Close only once `hello` has arrived: closing with it unread can surface as ECONNRESET or EPIPE.
      socket.once("data", () => {
        socket.end();
        if (++closed === 2) stopping.close();
      });
    });
    await new Promise<void>((resolve) => stopping.listen(paths.socket, resolve));
    let spawns = 0;
    let daemon: Promise<TestDaemon> | undefined;
    try {
      const client = await ensureDaemon({
        paths,
        connect: () => connectToDaemon(paths),
        spawnDaemon: () => {
          spawns += 1;
          daemon = startTestDaemon({ home });
        },
        timeoutMs: 20_000,
        pollMs: 20,
      });
      expect((await client.call("daemon.status", {})).pid).toBe(process.pid);
      client.close();
      expect(closed).toBe(2);
      expect(spawns).toBe(1);
    } finally {
      if (stopping.listening) stopping.close();
      await (await daemon)?.stop();
    }
  }, 30_000);
});

describe("daemonEnv", () => {
  it("passes the resolved home when FACTA_HOME is relative", () => {
    const env = { FACTA_HOME: ".facta", PATH: "/bin" };
    const paths = factaPaths(env);
    expect(daemonEnv(paths, env)).toEqual({ FACTA_HOME: paths.home, PATH: "/bin" });
    expect(isAbsolute(paths.home)).toBe(true);
  });

  // The shim has the environment of the shell that started the agent; the daemon never reads this.
  it("does not hand the relay's create token to the daemon", () => {
    const env = { FACTA_RELAY_CREATE_TOKEN: ["test", "create-token"].join("-"), PATH: "/bin" };
    const paths = factaPaths(env);
    expect(daemonEnv(paths, env)).toEqual({ PATH: "/bin", FACTA_HOME: paths.home });
  });

  // The daemon must not pick another home, e.g. the one the installed copy's install.json names.
  it.each([{ PATH: "/bin" }, { FACTA_HOME: "", PATH: "/bin" }])("sets the shim's home when FACTA_HOME is unset: %o", (env) => {
    const paths = factaPaths(env);
    expect(daemonEnv(paths, env)).toEqual({ PATH: "/bin", FACTA_HOME: paths.home });
  });
});

describe("ensureDaemon", () => {
  let home = "";
  let paths: FactaPaths;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "f-"));
    paths = factaPaths({ FACTA_HOME: home });
    await ensurePrivateDir(paths.home);
    await ensureToken(paths);
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  /** A fake daemon that becomes reachable `pollsAfterSpawn` connect attempts after spawnDaemon ran. */
  function fake(pollsAfterSpawn: number | null) {
    const state = { spawns: 0, attemptsSinceSpawn: 0, clock: 0 };
    const options: EnsureDaemonOptions = {
      paths,
      connect: () => {
        if (state.spawns === 0) return Promise.reject(refused());
        state.attemptsSinceSpawn += 1;
        return pollsAfterSpawn !== null && state.attemptsSinceSpawn > pollsAfterSpawn
          ? Promise.resolve(FAKE_CLIENT)
          : Promise.reject(refused());
      },
      spawnDaemon: () => void (state.spawns += 1),
      sleep: (ms) => Promise.resolve(void (state.clock += ms)),
      now: () => state.clock,
    };
    return { state, options };
  }

  it("returns the connection at once when the daemon is already reachable", async () => {
    const { state, options } = fake(0);
    state.spawns = 1;
    expect(await ensureDaemon(options)).toBe(FAKE_CLIENT);
    expect(state.spawns).toBe(1);
  });

  it("spawns once and returns the connection after 3 polls", async () => {
    const { state, options } = fake(3);
    expect(await ensureDaemon(options)).toBe(FAKE_CLIENT);
    expect(state.spawns).toBe(1);
    expect(state.attemptsSinceSpawn).toBe(4);
    expect(await stat(join(home, "daemon.spawn.lock")).catch(() => null)).toBeNull();
  });

  it("spawns once for three concurrent callers on one home", async () => {
    const { state, options: base } = fake(3);
    // The other callers wait for the lock holder's real file I/O: yield to it, and do not let the fake clock time them out.
    const options = { ...base, timeoutMs: Number.MAX_SAFE_INTEGER / 2, sleep: () => new Promise<void>((resolve) => setImmediate(resolve)) };
    const results = await Promise.all([ensureDaemon(options), ensureDaemon(options), ensureDaemon(options)]);
    expect(results).toEqual([FAKE_CLIENT, FAKE_CLIENT, FAKE_CLIENT]);
    expect(state.spawns).toBe(1);
  });

  it("replaces a spawn lock older than 10 s and spawns", async () => {
    const lock = join(home, "daemon.spawn.lock");
    await writeFile(lock, "");
    const old = new Date(Date.now() - 20_000);
    await utimes(lock, old, old);
    const { state, options } = fake(1);
    await ensureDaemon(options);
    expect(state.spawns).toBe(1);
  });

  it("does not spawn while a fresh spawn lock exists, and keeps the other shim's lock", async () => {
    const lock = join(home, "daemon.spawn.lock");
    await writeFile(lock, "");
    const { state, options } = fake(null);
    state.spawns = 0;
    const error = await ensureDaemon({ ...options, timeoutMs: 500, pollMs: 100 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonUnavailableError);
    expect(state.spawns).toBe(0);
    expect(await stat(lock)).toBeDefined();
  });

  it("times out with a message naming the daemon log when the daemon never appears", async () => {
    const { state, options } = fake(null);
    const error = await ensureDaemon({ ...options, timeoutMs: 5_000, pollMs: 100 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonUnavailableError);
    expect((error as Error).message).toContain(paths.daemonLog);
    expect(state.spawns).toBe(1);
    expect(state.clock).toBeGreaterThanOrEqual(5_000);
    expect(await stat(join(home, "daemon.spawn.lock")).catch(() => null)).toBeNull();
  });

  it("rethrows a protocol mismatch and never spawns", async () => {
    const mismatch = new DaemonCallError(JsonRpcCode.protocolMismatch, "mismatch");
    const { state, options } = fake(0);
    const error = await ensureDaemon({ ...options, connect: () => Promise.reject(mismatch) }).catch((e: unknown) => e);
    expect(error).toBe(mismatch);
    expect(state.spawns).toBe(0);
  });

  it("rethrows a mismatch that appears while polling", async () => {
    const mismatch = new DaemonCallError(JsonRpcCode.protocolMismatch, "mismatch");
    const { state, options } = fake(0);
    let calls = 0;
    const connect = (): Promise<DaemonClient> => (++calls === 1 ? Promise.reject(refused()) : Promise.reject(mismatch));
    expect(await ensureDaemon({ ...options, connect }).catch((e: unknown) => e)).toBe(mismatch);
    expect(state.spawns).toBe(1);
  });

  it("does not spawn for an error that is not 'unreachable'", async () => {
    const { state, options } = fake(0);
    const failure = new DaemonConnectionError("The server sent an invalid hello reply");
    expect(await ensureDaemon({ ...options, connect: () => Promise.reject(failure) }).catch((e: unknown) => e)).toBe(failure);
    expect(state.spawns).toBe(0);
  });

  it("tells the user to run init when the token file is missing, and never spawns", async () => {
    await rm(paths.token);
    const { state, options } = fake(0);
    const error = await ensureDaemon({ ...options, connect: () => connectToDaemon(paths) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SetupRequiredError);
    expect((error as Error).message).toContain("npx --ignore-scripts @qvan-studio/facta init");
    expect(state.spawns).toBe(0);
  });

  it("calls startService first and skips the spawn when it reports success", async () => {
    const { state, options } = fake(1);
    let started = 0;
    const startService = (): Promise<boolean> => {
      started += 1;
      state.spawns += 1; // the service manager started it
      return Promise.resolve(true);
    };
    await ensureDaemon({ ...options, spawnDaemon: () => { throw new Error("must not spawn"); }, startService });
    expect(started).toBe(1);
  });
});

describe("ensureDaemon when the shim stops", () => {
  let home = "";
  let paths: FactaPaths;
  let lock = "";
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "f-"));
    paths = factaPaths({ FACTA_HOME: home });
    await ensurePrivateDir(paths.home);
    lock = join(paths.home, "daemon.spawn.lock");
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  /** No daemon ever answers and no poll sleep ever ends, so only the abort can settle the call. */
  function stoppable() {
    const controller = new AbortController();
    const state = { spawns: 0, sleeps: 0 };
    let onSleep = (): void => undefined;
    const polling = new Promise<void>((resolve) => (onSleep = resolve));
    const options: EnsureDaemonOptions = {
      paths,
      signal: controller.signal,
      connect: () => Promise.reject(refused()),
      spawnDaemon: () => void (state.spawns += 1),
      sleep: () => {
        state.sleeps += 1;
        onSleep();
        return new Promise<void>(() => undefined);
      },
    };
    const start = (extra: Partial<EnsureDaemonOptions> = {}): Promise<unknown> =>
      ensureDaemon({ ...options, ...extra }).catch((e: unknown) => e);
    return { controller, state, polling, start };
  }

  it("removes its lock before abort() returns, and rejects without waiting for the poll sleep", async () => {
    const { controller, state, polling, start } = stoppable();
    const result = start();
    await polling;
    expect(existsSync(lock)).toBe(true);
    controller.abort();
    expect(existsSync(lock)).toBe(false);
    expect(await result).toBeInstanceOf(ShimStoppedError);
    expect(state.spawns).toBe(1);
  });

  it("removes a lock that is aborted the moment it appears on disk", async () => {
    const { controller, start } = stoppable();
    const result = start();
    while (!existsSync(lock)) await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    expect(existsSync(lock)).toBe(false);
    expect(await result).toBeInstanceOf(ShimStoppedError);
  });

  it("does not remove a lock another shim creates after the abort", async () => {
    const { controller, polling, start } = stoppable();
    const result = start();
    await polling;
    controller.abort();
    writeFileSync(lock, "", { flag: "wx" });
    await result;
    expect(existsSync(lock)).toBe(true);
  });

  it("leaves another shim's fresh lock in place", async () => {
    await writeFile(lock, "");
    const { controller, state, polling, start } = stoppable();
    const result = start();
    await polling;
    controller.abort();
    expect(await result).toBeInstanceOf(ShimStoppedError);
    expect(existsSync(lock)).toBe(true);
    expect(state.spawns).toBe(0);
  });

  it("starts nothing when the signal is aborted before the call", async () => {
    const { controller, state, start } = stoppable();
    controller.abort();
    let serviceStarts = 0;
    const startService = (): Promise<boolean> => Promise.resolve(void (serviceStarts += 1)).then(() => false);
    expect(await start({ startService })).toBeInstanceOf(ShimStoppedError);
    expect({ serviceStarts, spawns: state.spawns, sleeps: state.sleeps }).toEqual({ serviceStarts: 0, spawns: 0, sleeps: 0 });
    expect(existsSync(lock)).toBe(false);
  });

  it("takes no lock and spawns nothing when aborted while the lock is still ahead", async () => {
    const { controller, state, start } = stoppable();
    const startService = (): Promise<boolean> => {
      controller.abort();
      return Promise.resolve(false);
    };
    expect(await start({ startService })).toBeInstanceOf(ShimStoppedError);
    expect(state.spawns).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });
});
