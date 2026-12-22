import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";
import { ensureToken } from "../../src/home/token.ts";
import { DaemonCallError, DaemonConnectionError, type DaemonClient } from "../../src/ipc/client.ts";
import { JsonRpcCode } from "../../src/ipc/jsonrpc.ts";
import {
  daemonEnv,
  DaemonUnavailableError,
  ensureDaemon,
  isUnreachable,
  SetupRequiredError,
  connectToDaemon,
  type EnsureDaemonOptions,
} from "../../src/mcp/autostart.ts";

const FAKE_CLIENT: DaemonClient = { call: () => Promise.reject(new Error("unused")), close: () => undefined, closed: false };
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

describe("daemonEnv", () => {
  it("passes the resolved home when FACTA_HOME is relative", () => {
    const env = { FACTA_HOME: ".facta", PATH: "/bin" };
    const paths = factaPaths(env);
    expect(daemonEnv(paths, env)).toEqual({ FACTA_HOME: paths.home, PATH: "/bin" });
    expect(isAbsolute(paths.home)).toBe(true);
  });

  it.each([{ PATH: "/bin" }, { FACTA_HOME: "", PATH: "/bin" }])("leaves an unset FACTA_HOME alone: %o", (env) => {
    expect(daemonEnv(factaPaths(env), env)).toEqual(env);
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
    expect((error as Error).message).toContain("npx @qvan-studio/facta init");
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
