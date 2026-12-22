import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { readDaemonInfo } from "../../src/home/daemon-info.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";
import { ensureToken, readToken } from "../../src/home/token.ts";
import { connectDaemon } from "../../src/ipc/client.ts";
import { startTestDaemon } from "../helpers/test-daemon.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/main.ts");
const EXIT_WITHIN_MS = 1_000;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitUntil(done: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return done();
}

/** The real entry point run by Node (it strips the types), speaking MCP over real stdio pipes. */
describe("facta mcp (process level)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  function shim(home: string): { client: Client; transport: StdioClientTransport; errors: Error[] } {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", "--agent", "test"],
      env: { FACTA_HOME: home },
      stderr: "ignore",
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
    let daemonPid = 0;
    cleanups.push(async () => {
      // Only the daemon this test started: its pid comes from this home's daemon.json.
      const token = (await readToken(paths)) ?? "";
      const client = await connectDaemon({ socketPath: paths.socket, token }).catch(() => null);
      await client?.call("daemon.shutdown", {}).catch(() => undefined);
      client?.close();
      if (daemonPid !== 0) await waitUntil(() => !isAlive(daemonPid), 5_000);
      await rm(home, { recursive: true, force: true });
    });

    const { client, transport } = shim(home);
    await client.connect(transport);
    const shimPid = transport.pid ?? 0; // the transport forgets it after close()
    expect(shimPid).toBeGreaterThan(0);
    const reply = await client.callTool({ name: "context", arguments: {} });
    expect(reply.isError).toBeFalsy();
    daemonPid = (await readDaemonInfo(paths))?.pid ?? 0;
    expect(daemonPid).toBeGreaterThan(0);
    expect(daemonPid).not.toBe(shimPid);

    await client.close();
    expect(await waitUntil(() => !isAlive(shimPid), EXIT_WITHIN_MS)).toBe(true);
    expect(isAlive(daemonPid)).toBe(true);
  });
});
