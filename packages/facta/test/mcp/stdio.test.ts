import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { readDaemonInfo } from "../../src/home/daemon-info.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";
import { ensureToken } from "../../src/home/token.ts";
import { connectDaemon } from "../../src/ipc/client.ts";
import { isAlive, removeSpawnedHome, waitUntil } from "../helpers/process.ts";
import { STOP_SPAWNED_DAEMON_TIMEOUT_MS, stopSpawnedDaemon } from "../helpers/stop-spawned-daemon.ts";
import { startTestDaemon } from "../helpers/test-daemon.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/main.ts");
const EXIT_WITHIN_MS = 1_000;
/** Above the shim's own 5 s autostart limit, so a slow start fails with the shim's message, not a test timeout. */
const AUTOSTART_TEST_TIMEOUT_MS = 20_000;
/** How long the daemon that cannot start may take to say so, on a loaded machine. */
const DAEMON_FAILS_WITHIN_MS = 20_000;
const DAEMON_INFO_WITHIN_MS = 10_000;

/** The real entry point run by Node (it strips the types), speaking MCP over real stdio pipes. */
describe("facta mcp (process level)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  }, STOP_SPAWNED_DAEMON_TIMEOUT_MS);

  function shim(home: string, cwd?: string): { client: Client; transport: StdioClientTransport; errors: Error[] } {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", "--agent", "test"],
      env: { FACTA_HOME: home },
      stderr: "ignore",
      ...(cwd === undefined ? {} : { cwd }),
    });
    const errors: Error[] = [];
    transport.onerror = (error) => void errors.push(error);
    const client = new Client({ name: "facta-test", version: "0.0.0" });
    cleanups.push(() => client.close());
    return { client, transport, errors };
  }

  it("writes only protocol messages to stdout, and exits within 1 s of stdin closing while the daemon keeps running", async () => {
    const daemon = await startTestDaemon();
    cleanups.push(() => daemon.stop());
    const { client, transport, errors } = shim(daemon.home);
    await client.connect(transport);
    const pid = transport.pid ?? 0; // the transport forgets it after close()
    expect(pid).toBeGreaterThan(0);

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(7);
    const reply = await client.callTool({ name: "recall", arguments: { query: "pnpm", scope: "global" } });
    expect(reply.isError).toBeFalsy();
    expect(errors).toEqual([]);

    await client.close();
    expect(await waitUntil(() => !isAlive(pid), EXIT_WITHIN_MS)).toBe(true);
    const again = await connectDaemon({ socketPath: daemon.paths.socket, token: daemon.token });
    try {
      expect(await again.call("daemon.status", {})).toMatchObject({ protocolVersion: "1.0" });
    } finally {
      again.close();
    }
  });

  it("writes only JSON-RPC messages to stdout (raw pipe, no SDK client in between)", async () => {
    const daemon = await startTestDaemon();
    cleanups.push(() => daemon.stop());
    const child = spawn(process.execPath, [MAIN, "mcp"], { env: { ...process.env, FACTA_HOME: daemon.home }, stdio: ["pipe", "pipe", "ignore"] });
    cleanups.push(async () => void child.kill("SIGKILL"));
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => void (stdout += chunk.toString()));
    const send = (message: object): void => void child.stdin.write(`${JSON.stringify(message)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "recall", arguments: { query: "pnpm" } } });
    expect(await waitUntil(() => stdout.split("\n").filter((line) => line.includes('"id":3')).length > 0, 10_000)).toBe(true);
    const lines = stdout.split("\n").filter((line) => line !== "");
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) expect(JSON.parse(line)).toMatchObject({ jsonrpc: "2.0" });
  });

  it("starts the daemon itself when none is running, and leaves it running when the shim exits", async () => {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    const paths = factaPaths({ FACTA_HOME: home });
    await ensurePrivateDir(paths.home);
    await ensureToken(paths);
    // Runs after the shim is closed (cleanups run in reverse), so nothing can spawn another daemon.
    cleanups.push(async () => {
      await stopSpawnedDaemon(paths);
      await removeSpawnedHome(home);
    });

    const { client, transport } = shim(home);
    await client.connect(transport);
    const shimPid = transport.pid ?? 0; // the transport forgets it after close()
    expect(shimPid).toBeGreaterThan(0);
    const reply = await client.callTool({ name: "context", arguments: {} });
    expect(reply.isError).toBeFalsy();
    // The daemon answers on its socket before it writes daemon.json.
    let daemonPid = 0;
    expect(await waitUntil(async () => (daemonPid = (await readDaemonInfo(paths))?.pid ?? 0) > 0, DAEMON_INFO_WITHIN_MS)).toBe(true);
    expect(daemonPid).not.toBe(shimPid);

    await client.close();
    expect(await waitUntil(() => !isAlive(shimPid), EXIT_WITHIN_MS)).toBe(true);
    expect(isAlive(daemonPid)).toBe(true);
  }, AUTOSTART_TEST_TIMEOUT_MS);

  it("starts the daemon on the shim's own home when FACTA_HOME is relative", async () => {
    // The daemon runs with its home as working directory, so an unresolved ".facta" became ".facta/.facta".
    const home = await mkdtemp(join(tmpdir(), "f-"));
    const paths = factaPaths({ FACTA_HOME: home });
    await ensurePrivateDir(paths.home);
    await ensureToken(paths);
    cleanups.push(async () => {
      await stopSpawnedDaemon(paths);
      await removeSpawnedHome(home);
    });

    const { client, transport } = shim(basename(home), tmpdir());
    await client.connect(transport);
    const reply = await client.callTool({ name: "context", arguments: {} });
    expect(reply.isError).toBeFalsy();
  }, AUTOSTART_TEST_TIMEOUT_MS);

  /**
   * A shim whose daemon cannot start (invalid config.json) is stopped while it holds the spawn lock.
   * The daemon's pid is unknown, so the cleanup waits for its "daemon failed" log line before removing
   * the home: a daemon that found no config.json any more would start and stay.
   */
  async function stopWhileStarting(stop: (child: ChildProcess) => void): Promise<void> {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    const paths = factaPaths({ FACTA_HOME: home });
    await ensurePrivateDir(paths.home);
    await ensureToken(paths);
    await writeFile(paths.config, "not json");
    cleanups.push(async () => {
      const failed = await waitUntil(async () => (await readFile(paths.daemonLog, "utf8").catch(() => "")).includes("daemon failed"), DAEMON_FAILS_WITHIN_MS);
      await removeSpawnedHome(home);
      expect(failed).toBe(true);
    });

    const child = spawn(process.execPath, [MAIN, "mcp"], { env: { ...process.env, FACTA_HOME: home }, stdio: ["pipe", "ignore", "ignore"] });
    cleanups.push(async () => void child.kill("SIGKILL"));
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    const lock = join(paths.home, "daemon.spawn.lock");
    expect(await waitUntil(() => existsSync(lock), 10_000)).toBe(true);
    stop(child);
    expect(await waitUntil(exited, EXIT_WITHIN_MS)).toBe(true);
    expect(child.exitCode).toBe(0);
    expect(existsSync(lock)).toBe(false);
  }

  it("removes its spawn lock when stdin closes while the daemon is starting", async () => {
    await stopWhileStarting((child) => void child.stdin?.end());
  }, AUTOSTART_TEST_TIMEOUT_MS);

  // Windows has no SIGTERM: kill() ends the process without running any handler.
  it.runIf(process.platform !== "win32")("removes its spawn lock on SIGTERM while the daemon is starting", async () => {
    await stopWhileStarting((child) => void child.kill("SIGTERM"));
  }, AUTOSTART_TEST_TIMEOUT_MS);
});
