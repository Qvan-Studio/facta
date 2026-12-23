import { spawn, type ChildProcess } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryService } from "../../../src/app/index.ts";
import { listenUnix } from "../../../src/daemon/ipc/socket-listen.ts";
import { clientProof, newNonce } from "../../../src/ipc/auth.ts";
import { JsonRpcCode } from "../../../src/ipc/jsonrpc.ts";
import { RawConnection } from "../../helpers/raw-client.ts";
import { startTestDaemon, type TestDaemon } from "../../helpers/test-daemon.ts";

const posix = process.platform !== "win32";

/** Reads the umask without the deprecated no-argument call. */
/** Lets pending I/O callbacks (the server's accept) run; setImmediate is not faked. */
async function settleIo(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

function currentUmask(): number {
  const previous = process.umask(0o022);
  process.umask(previous);
  return previous;
}

const HELLO = (clientNonce: string, protocolVersion = "1.0") => ({
  jsonrpc: "2.0",
  id: 1,
  method: "hello",
  params: { protocolVersion, client: { name: "raw", version: "0.0.0" }, clientNonce },
});

describe("socket server", () => {
  const daemons: TestDaemon[] = [];
  const connections: RawConnection[] = [];
  const dirs: string[] = [];
  const children: ChildProcess[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    for (const c of connections.splice(0)) c.destroy();
    for (const child of children.splice(0)) child.kill("SIGKILL");
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function start(services?: Partial<MemoryService>): Promise<TestDaemon> {
    const daemon = await startTestDaemon(services === undefined ? {} : { services });
    daemons.push(daemon);
    return daemon;
  }

  async function open(daemon: TestDaemon): Promise<RawConnection> {
    const connection = await RawConnection.open(daemon.socketPath);
    connections.push(connection);
    return connection;
  }

  async function makeHome(): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    dirs.push(home);
    return home;
  }

  describe.skipIf(!posix)("permissions", () => {
    it("listens on a 0600 socket inside a 0700 home", async () => {
      const daemon = await start();
      const socket = await lstat(daemon.socketPath);
      expect(socket.isSocket()).toBe(true);
      expect(socket.mode & 0o777).toBe(0o600);
      expect((await lstat(daemon.home)).mode & 0o777).toBe(0o700);
    });

    it("tightens a home that is wider than 0700", async () => {
      const home = await makeHome();
      await chmod(home, 0o755);
      const daemon = await startTestDaemon({ home });
      daemons.push(daemon);
      expect((await lstat(home)).mode & 0o777).toBe(0o700);
    });

    it("never deletes a regular file at the socket path, and names it in the refusal", async () => {
      const home = await makeHome();
      const socketPath = join(home, "daemon.sock");
      await writeFile(socketPath, "precious");
      await expect(startTestDaemon({ home })).rejects.toThrow(socketPath);
      expect(await readFile(socketPath, "utf8")).toBe("precious");
    });

    it("replaces a stale socket left by a killed process", async () => {
      const home = await makeHome();
      const socketPath = join(home, "daemon.sock");
      const script = `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => console.log("up"))`;
      const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
      children.push(child);
      await new Promise<void>((resolve) => child.stdout?.once("data", () => resolve()));
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
      expect((await lstat(socketPath)).isSocket()).toBe(true);

      const daemon = await startTestDaemon({ home });
      daemons.push(daemon);
      const connection = await open(daemon);
      await connection.handshake(daemon.token);
    });

    it("restores the umask after listening", async () => {
      const before = currentUmask();
      const daemon = await start();
      expect(currentUmask()).toBe(before);
      expect(daemon.socketPath).toBeTruthy();
    });

    it("creates the socket 0600 from the umask alone, before any chmod", async () => {
      const dir = await makeHome();
      const server = createServer();
      await listenUnix(server, join(dir, "s.sock"), { chmodSocket: () => Promise.resolve() });
      try {
        expect((await lstat(join(dir, "s.sock"))).mode & 0o777).toBe(0o600);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("restores the umask when listening fails", async () => {
      const dir = await makeHome();
      const before = currentUmask();
      const server: Server = createServer();
      await expect(listenUnix(server, join(dir, "no-such-dir", "s.sock"))).rejects.toThrow();
      expect(currentUmask()).toBe(before);
    });

    it("refuses when the socket ends up with the wrong mode", async () => {
      const dir = await makeHome();
      const server = createServer();
      await expect(
        listenUnix(server, join(dir, "s.sock"), { chmodSocket: (path) => chmod(path, 0o666) }),
      ).rejects.toThrow(/mode/);
      expect(server.listening).toBe(false);
    });
  });

  describe("handshake", () => {
    it("writes nothing before it receives hello", async () => {
      const daemon = await start();
      const connection = await open(daemon);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(connection.bytesReceived).toBe(0);
      connection.sendText("not json at all\n");
      await connection.waitClosed();
      expect(connection.bytesReceived).toBe(0);
    });

    it("answers a method sent before authenticate with -32000 and closes", async () => {
      const daemon = await start();
      const connection = await open(daemon);
      connection.send(HELLO(newNonce()));
      await connection.response(1);
      connection.send({ jsonrpc: "2.0", id: 2, method: "daemon.status", params: {} });
      const response = await connection.response(2);
      expect(response).toMatchObject({ error: { code: JsonRpcCode.unauthenticated } });
      await connection.waitClosed();
    });

    it("answers a method sent instead of hello with -32000 and closes", async () => {
      const daemon = await start();
      const connection = await open(daemon);
      connection.send({ jsonrpc: "2.0", id: 7, method: "daemon.status", params: {} });
      expect(await connection.response(7)).toMatchObject({ error: { code: JsonRpcCode.unauthenticated } });
      await connection.waitClosed();
    });

    it("closes on a bad clientProof and serves nothing afterwards", async () => {
      const daemon = await start();
      const connection = await open(daemon);
      connection.send(HELLO(newNonce()));
      await connection.response(1);
      connection.send({ jsonrpc: "2.0", id: 2, method: "authenticate", params: { clientProof: newNonce() } });
      expect(await connection.response(2)).toMatchObject({ error: { code: JsonRpcCode.unauthenticated } });
      await connection.waitClosed();
    });

    it("rejects a proof computed with another token", async () => {
      const daemon = await start();
      const connection = await open(daemon);
      const clientNonce = newNonce();
      connection.send(HELLO(clientNonce));
      const hello = (await connection.response(1)) as { result: { serverNonce: string } };
      const wrong = clientProof(newNonce(), clientNonce, hello.result.serverNonce);
      connection.send({ jsonrpc: "2.0", id: 2, method: "authenticate", params: { clientProof: wrong } });
      expect(await connection.response(2)).toMatchObject({ error: { code: JsonRpcCode.unauthenticated } });
      await connection.waitClosed();
    });

    it("closes a connection that sends no hello within 5 s", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const daemon = await start();
      const connection = await RawConnection.open(daemon.socketPath);
      connections.push(connection);
      // On Windows the client's connect can fire before the server's accept starts its timer.
      await settleIo();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(connection.socket.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      vi.useRealTimers();
      await connection.waitClosed();
    });

    it("keeps a connection open after the handshake completes, past the handshake timeout", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const daemon = await start();
      const connection = await RawConnection.open(daemon.socketPath);
      connections.push(connection);
      await connection.handshake(daemon.token);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(connection.socket.destroyed).toBe(false);
      connection.send({ jsonrpc: "2.0", id: 3, method: "daemon.status" });
      expect(await connection.response(3)).toMatchObject({ result: { pid: process.pid } });
    });

    it("answers hello with another protocol major with -32001 mentioning `facta upgrade`, then closes", async () => {
      const daemon = await start();
      const connection = await open(daemon);
      connection.send(HELLO(newNonce(), "2.0"));
      const response = await connection.response(1);
      expect(response).toMatchObject({ error: { code: JsonRpcCode.protocolMismatch } });
      expect(JSON.stringify(response)).toContain("facta upgrade");
      await connection.waitClosed();
    });

    it("rejects a hello with invalid params with -32602 and closes", async () => {
      const daemon = await start();
      const connection = await open(daemon);
      connection.send({ jsonrpc: "2.0", id: 1, method: "hello", params: { protocolVersion: "1.0" } });
      expect(await connection.response(1)).toMatchObject({ error: { code: JsonRpcCode.invalidParams } });
      await connection.waitClosed();
    });
  });

  describe("serving", () => {
    async function ready(services?: Partial<MemoryService>): Promise<{ daemon: TestDaemon; connection: RawConnection }> {
      const daemon = await start(services);
      const connection = await open(daemon);
      await connection.handshake(daemon.token);
      return { daemon, connection };
    }

    const echoRecall = (delayMs: (query: string) => number): Partial<MemoryService> => ({
      recall: async (_ctx, input) => {
        await new Promise((resolve) => setTimeout(resolve, delayMs(input.query)));
        return {
          memories: [{ id: "0190a000-0000-7000-8000-000000000001", scope: "global", kind: "fact", tags: [], text: input.query, pinned: false, score: 1 }],
          warnings: [],
        };
      },
    });

    it("answers 10 concurrent calls on one connection with the right ids", async () => {
      const { connection } = await ready(echoRecall((q) => (10 - Number(q)) * 15));
      for (let n = 0; n < 10; n++) {
        connection.send({ jsonrpc: "2.0", id: 100 + n, method: "memory.recall", params: { ctx: { agent: "cli" }, query: String(n) } });
      }
      for (let n = 0; n < 10; n++) {
        const response = (await connection.response(100 + n)) as { result: { memories: Array<{ text: string }> } };
        expect(response.result.memories[0]?.text).toBe(String(n));
      }
    });

    it("answers the 17th concurrent request with -32005 and serves the first 16", async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const { connection } = await ready({
        recall: async () => {
          await gate;
          return { memories: [], warnings: [] };
        },
      });
      for (let n = 0; n < 17; n++) {
        connection.send({ jsonrpc: "2.0", id: 200 + n, method: "memory.recall", params: { ctx: { agent: "cli" }, query: "q" } });
      }
      expect(await connection.response(216)).toMatchObject({ error: { code: JsonRpcCode.unavailable } });
      release();
      for (let n = 0; n < 16; n++) expect(await connection.response(200 + n)).toMatchObject({ result: { memories: [] } });
    });

    it("closes a connection that sends a frame over 1 MiB with -32600", async () => {
      const { connection } = await ready();
      connection.sendText(`${"x".repeat(1_048_577)}\n`);
      expect(await connection.response(null as unknown as number)).toMatchObject({ error: { code: JsonRpcCode.invalidRequest } });
      await connection.waitClosed();
    });

    it("ignores notifications and treats missing params of daemon.* as {}", async () => {
      const { connection } = await ready();
      connection.send({ jsonrpc: "2.0", method: "daemon.status", params: {} });
      connection.send({ jsonrpc: "2.0", id: 5, method: "daemon.status" });
      expect(await connection.response(5)).toMatchObject({ result: { pid: process.pid } });
      expect(connection.responses.filter((r) => r.id === null)).toHaveLength(0);
    });

    it("answers unknown methods with -32601 and prototype names do not resolve", async () => {
      const { connection } = await ready();
      connection.send({ jsonrpc: "2.0", id: 8, method: "memory.nope", params: {} });
      connection.send({ jsonrpc: "2.0", id: 9, method: "constructor", params: {} });
      expect(await connection.response(8)).toMatchObject({ error: { code: JsonRpcCode.methodNotFound } });
      expect(await connection.response(9)).toMatchObject({ error: { code: JsonRpcCode.methodNotFound } });
    });

    it("answers invalid params with -32602 naming only the failing paths", async () => {
      const { connection } = await ready();
      connection.send({ jsonrpc: "2.0", id: 6, method: "memory.recall", params: { ctx: { agent: "cli" }, query: "" } });
      const response = (await connection.response(6)) as { error: { code: number; data: { paths: string[] } } };
      expect(response.error.code).toBe(JsonRpcCode.invalidParams);
      expect(response.error.data.paths).toEqual(["query"]);
    });

    it("answers hello beyond the connection cap with -32005 and closes", async () => {
      const daemon = await start();
      const open64: RawConnection[] = [];
      for (let n = 0; n < 64; n++) open64.push(await open(daemon));
      const extra = await open(daemon);
      extra.send({ jsonrpc: "2.0", id: 1, method: "hello", params: { protocolVersion: "1.0", client: { name: "raw", version: "0.0.0" }, clientNonce: newNonce() } });
      expect(await extra.response(1)).toMatchObject({ error: { code: JsonRpcCode.unavailable } });
      await extra.waitClosed();
      expect(open64[0]?.socket.destroyed).toBe(false);
    });
  });

  it.skipIf(!posix)("refuses a home whose socket path is too long for a Unix socket", async () => {
    const long = join(tmpdir(), "f-".padEnd(120, "x"));
    await mkdir(long, { recursive: true });
    dirs.push(long);
    await expect(startTestDaemon({ home: long })).rejects.toThrow(/too long/);
  });
});
