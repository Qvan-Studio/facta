import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryService } from "../../src/app/index.ts";
import type { Listener } from "../../src/daemon/daemon.ts";
import type { Logger } from "../../src/daemon/log.ts";
import { acquireDaemonLock } from "../../src/daemon/wire.ts";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { readToken } from "../../src/home/token.ts";
import { connectDaemon, type DaemonClient } from "../../src/ipc/client.ts";
import { FACTA_VERSION } from "../../src/ipc/version.ts";
import { removeSpawnedHome } from "../helpers/process.ts";
import { startTestDaemon, type StartTestDaemonOptions, type TestDaemon } from "../helpers/test-daemon.ts";

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

describe("startDaemon", () => {
  const daemons: TestDaemon[] = [];
  const clients: DaemonClient[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    for (const client of clients.splice(0)) client.close();
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
  });

  async function start(options: Parameters<typeof startTestDaemon>[0] = {}): Promise<TestDaemon> {
    const daemon = await startTestDaemon(options);
    daemons.push(daemon);
    return daemon;
  }

  async function connect(daemon: TestDaemon): Promise<DaemonClient> {
    const client = await connectDaemon({ socketPath: daemon.socketPath, token: daemon.token });
    clients.push(client);
    return client;
  }

  it("writes daemon.json with the pid and the HTTP port once it listens", async () => {
    const daemon = await start();
    const info = JSON.parse(await readFile(daemon.paths.daemonInfo, "utf8")) as Record<string, unknown>;
    expect(info).toMatchObject({
      pid: process.pid,
      httpPort: daemon.httpPort,
      protocolVersion: "1.0",
      daemonVersion: FACTA_VERSION,
      socketPath: daemon.socketPath,
    });
    expect(Number.isNaN(Date.parse(String(info.startedAt)))).toBe(false);
  });

  it("remembers and recalls over the socket", async () => {
    const daemon = await start();
    const client = await connect(daemon);
    const ctx = { agent: "cli" };
    const remembered = await client.call("memory.remember", { ctx, text: "Use pnpm in this repo", scope: "global" });
    const recalled = await client.call("memory.recall", { ctx, query: "pnpm" });
    expect(recalled.memories.map((m) => m.id)).toContain(remembered.id);
  });

  it("stores and recalls a memory in a nested-group repository scope", async () => {
    const daemon = await start();
    const client = await connect(daemon);
    // A made-up GitLab subgroup checkout, inside the daemon's temp home so stop() removes it.
    const cwd = join(daemon.home, "checkout");
    await mkdir(join(cwd, ".git"), { recursive: true });
    await writeFile(join(cwd, ".git", "config"), '[remote "origin"]\n\turl = https://gitlab.example.com/acme/platform/widgets.git\n');
    const ctx = { agent: "cli", cwd };

    const remembered = await client.call("memory.remember", { ctx, text: "Use pnpm in this repo", scope: "repo" });
    const recalled = await client.call("memory.recall", { ctx, query: "pnpm", scope: "repo" });

    expect(remembered.scope).toBe("repo:acme/platform/widgets");
    expect(recalled.memories.map((m) => [m.id, m.scope])).toContainEqual([remembered.id, "repo:acme/platform/widgets"]);
  });

  it("reports its state in daemon.status", async () => {
    const daemon = await start();
    const client = await connect(daemon);
    const status = await client.call("daemon.status", {});
    expect(status).toMatchObject({ pid: process.pid, httpPort: daemon.httpPort, embedBacklog: expect.any(Number) as number });
    expect(status.deviceId).toHaveLength(43);
  });

  it("counts live memories per scope in daemon.status and leaves out a scope with none", async () => {
    const daemon = await start();
    const client = await connect(daemon);
    const ctx = { agent: "cli" };
    expect((await client.call("daemon.status", {})).memories).toEqual({ total: 0, byScope: [] });
    await client.call("memory.remember", { ctx, text: "Use pnpm in this repo", scope: "global" });
    const forgotten = await client.call("memory.remember", { ctx, text: "Deploys run on Fridays", scope: "global" });
    expect((await client.call("daemon.status", {})).memories).toEqual({ total: 2, byScope: [{ scope: "global", count: 2 }] });
    await client.call("memory.forget", { ctx, id: forgotten.id });
    expect((await client.call("daemon.status", {})).memories).toEqual({ total: 1, byScope: [{ scope: "global", count: 1 }] });
  });

  it("lets an in-flight request finish on stop(), then removes daemon.json and the socket", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const services: Partial<MemoryService> = {
      recall: async () => {
        await gate;
        return { memories: [], warnings: [] };
      },
    };
    const daemon = await start({ services });
    const client = await connect(daemon);
    const pending = client.call("memory.recall", { ctx: { agent: "cli" }, query: "q" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const stopping = daemon.daemon.stop("test");
    let stopped = false;
    void stopping.then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopped).toBe(false); // still waiting for the request
    expect(await exists(daemon.paths.daemonInfo)).toBe(true);

    release();
    await expect(pending).resolves.toEqual({ memories: [], warnings: [] });
    await stopping;
    expect(await exists(daemon.paths.daemonInfo)).toBe(false);
    if (process.platform !== "win32") expect(await exists(daemon.socketPath)).toBe(false);
  });

  it("answers requests that arrive during shutdown with -32005", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const daemon = await start({
      services: {
        recall: async () => {
          await gate;
          return { memories: [], warnings: [] };
        },
      },
    });
    const client = await connect(daemon);
    const slow = client.call("memory.recall", { ctx: { agent: "cli" }, query: "q" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stopping = daemon.daemon.stop("test");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(client.call("daemon.status", {})).rejects.toMatchObject({ code: -32005 });
    release();
    await slow;
    await stopping;
  });

  it("stops after daemon.shutdown and answers it first", async () => {
    const daemon = await start();
    const client = await connect(daemon);
    expect(await client.call("daemon.shutdown", {})).toEqual({ ok: true });
    await daemon.daemon.closed;
    expect(await exists(daemon.paths.daemonInfo)).toBe(false);
  });

  // The MCP shim relies on this order (mcp/autostart.ts): without daemon.json the lock is taken to be free.
  it("removes daemon.json before it releases the daemon lock", async () => {
    let paths: TestDaemon["paths"] | undefined;
    let infoAtRelease: boolean | undefined;
    const daemon = await start({
      wrapLock: (lock) => ({
        release: () => {
          infoAtRelease = existsSync(paths?.daemonInfo ?? "");
          lock.release();
        },
      }),
    });
    paths = daemon.paths;
    expect(existsSync(paths.daemonInfo)).toBe(true);
    await daemon.daemon.stop("test");
    expect(infoAtRelease).toBe(false);
  });

  it("has an idempotent stop() that releases the lock so a restart works at once", async () => {
    const first = await start();
    await Promise.all([first.daemon.stop("a"), first.daemon.stop("b")]);
    await first.daemon.stop("c");
    const second = await startTestDaemon({ home: first.home });
    daemons.push(second);
    expect(second.socketPath).toBe(first.socketPath);
  });

  it("exits 1 when shutdown passes the 15 s hard deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const exit = vi.fn();
    const daemon = await start({
      exit,
      services: {
        recall: () => new Promise(() => undefined), // never settles
      },
    });
    vi.useRealTimers();
    const client = await connect(daemon);
    void client.call("memory.recall", { ctx: { agent: "cli" }, query: "q" }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopping = daemon.daemon.stop("test");
    await vi.advanceTimersByTimeAsync(14_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(exit).toHaveBeenCalledWith(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await stopping;
  });
});

/** A listener that holds startup in `start()` until the test releases or fails it. */
function gatedListener() {
  let reach: () => void = () => undefined;
  let release: () => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  const stop = vi.fn(async () => undefined);
  const listener: Listener = {
    start: async () => {
      reach();
      await gate;
      return {};
    },
    stop,
  };
  return { listener, reached, release, fail, stop };
}

describe("startDaemon, shut down while it is still starting", () => {
  const homes: string[] = [];
  const daemons: TestDaemon[] = [];
  const clients: DaemonClient[] = [];
  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
    await Promise.all(homes.splice(0).map(removeSpawnedHome));
  });

  /** Starts a daemon, holds it before daemon.json is written, and gets `daemon.shutdown` answered. */
  async function shutDownEarly(options: StartTestDaemonOptions = {}) {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    const paths: FactaPaths = factaPaths({ FACTA_HOME: home });
    const gate = gatedListener();
    const starting = startTestDaemon({ ...options, home, extraListeners: [gate.listener] });
    await gate.reached;
    const token = (await readToken(paths)) ?? "";
    const client = await connectDaemon({ socketPath: paths.socket, token });
    clients.push(client);
    expect(await client.call("daemon.shutdown", {})).toEqual({ ok: true });
    expect(await exists(paths.daemonInfo)).toBe(false);
    return { paths, token, gate, starting };
  }

  it("finishes starting, then stops and leaves nothing behind", async () => {
    const { paths, token, gate, starting } = await shutDownEarly();
    gate.release();
    const daemon = await starting;
    daemons.push(daemon);
    await daemon.daemon.closed;

    expect(await exists(paths.daemonInfo)).toBe(false);
    expect(gate.stop).toHaveBeenCalledTimes(1);
    await expect(connectDaemon({ socketPath: paths.socket, token })).rejects.toThrow("Cannot connect");
    await expect(fetch(`http://127.0.0.1:${daemon.httpPort}/`)).rejects.toThrow();
    acquireDaemonLock(paths.lock).release();
  });

  it("does not run the shutdown as well when startup then fails", async () => {
    const messages: string[] = [];
    const record = (msg: string): void => void messages.push(msg);
    const log: Logger = { debug: record, info: record, warn: record, error: record, child: () => log };
    const { gate, starting } = await shutDownEarly({ log });

    gate.fail(new Error("listener could not start"));
    await expect(starting).rejects.toThrow("listener could not start");
    await new Promise((resolve) => setImmediate(resolve)); // a shutdown queued by the failure would have run by now
    expect(messages).not.toContain("daemon stopping");
  });
});
