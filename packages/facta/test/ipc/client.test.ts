import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clientProof, newNonce, serverProof } from "../../src/ipc/auth.ts";
import {
  connectDaemon,
  DaemonCallError,
  DaemonConnectionClosedError,
  DaemonConnectionError,
  type DaemonClient,
} from "../../src/ipc/client.ts";
import { createFrameDecoder, encodeFrame } from "../../src/ipc/framing.ts";
import { errorResponse, JsonRpcCode, resultResponse } from "../../src/ipc/jsonrpc.ts";

const TOKEN = newNonce(); // any 43-char string will do; generated, never a real token

interface Received {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
}

type Reply = (request: Received, socket: Socket, state: { serverNonce: string }) => void;

interface FakeOptions { wrongProof?: boolean; mismatch?: boolean; silentHello?: boolean; badHello?: boolean; closeOnHello?: boolean; onMethod?: Reply }

/** A scripted daemon: answers hello (optionally with a wrong proof), authenticate, then `onMethod`. */
class FakeDaemon {
  readonly received: Received[] = [];
  private server: Server | undefined;
  private dir = "";
  socketPath = "";
  private readonly options: FakeOptions;

  constructor(options: FakeOptions = {}) {
    this.options = options;
  }

  async start(): Promise<void> {
    this.dir = await mkdtemp(join(tmpdir(), "f-"));
    // Windows has no Unix sockets: a private pipe name per fake daemon.
    this.socketPath =
      process.platform === "win32" ? `\\\\.\\pipe\\facta-test-${newNonce().slice(0, 12)}` : join(this.dir, "s.sock");
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve) => this.server?.listen(this.socketPath, resolve));
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(this.dir, { recursive: true, force: true });
  }

  private accept(socket: Socket): void {
    const decoder = createFrameDecoder();
    const state = { serverNonce: newNonce() };
    socket.on("error", () => undefined);
    socket.on("data", (data) => {
      for (const line of decoder.push(typeof data === "string" ? Buffer.from(data) : data)) {
        const request = JSON.parse(line) as Received;
        this.received.push(request);
        this.reply(request, socket, state);
      }
    });
  }

  private reply(request: Received, socket: Socket, state: { serverNonce: string }): void {
    if (request.method === "hello") {
      if (this.options.silentHello) return; // accepts the connection, never answers
      if (this.options.closeOnHello) {
        // Only once `hello` has arrived: closing with it unread can surface as ECONNRESET or EPIPE.
        socket.end();
        return;
      }
      if (this.options.badHello) {
        socket.write(encodeFrame(resultResponse(request.id, { unexpected: true })));
        return;
      }
      if (this.options.mismatch) {
        socket.write(encodeFrame(errorResponse(request.id, JsonRpcCode.protocolMismatch, "Run `facta upgrade`.", { daemonProtocolVersion: "2.0" })));
        return;
      }
      const clientNonce = request.params.clientNonce as string;
      const proofToken = this.options.wrongProof ? newNonce() : TOKEN;
      socket.write(
        encodeFrame(
          resultResponse(request.id, {
            protocolVersion: "1.0",
            daemonVersion: "0.1.0",
            serverNonce: state.serverNonce,
            serverProof: serverProof(proofToken, clientNonce, state.serverNonce),
          }),
        ),
      );
      return;
    }
    if (request.method === "authenticate") {
      const helloNonce = this.received.find((r) => r.method === "hello")?.params.clientNonce as string;
      const expected = clientProof(TOKEN, helloNonce, state.serverNonce);
      const ok = request.params.clientProof === expected;
      socket.write(encodeFrame(ok ? resultResponse(request.id, { ok: true }) : errorResponse(request.id, JsonRpcCode.unauthenticated, "bad proof")));
      return;
    }
    this.options.onMethod?.(request, socket, state);
  }
}

describe("connectDaemon", () => {
  const daemons: FakeDaemon[] = [];
  const clients: DaemonClient[] = [];
  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
  });

  async function fake(options?: ConstructorParameters<typeof FakeDaemon>[0]): Promise<FakeDaemon> {
    const daemon = new FakeDaemon(options);
    await daemon.start();
    daemons.push(daemon);
    return daemon;
  }

  async function connect(daemon: FakeDaemon): Promise<DaemonClient> {
    const client = await connectDaemon({ socketPath: daemon.socketPath, token: TOKEN });
    clients.push(client);
    return client;
  }

  const status = {
    pid: 4242,
    daemonVersion: "0.1.0",
    protocolVersion: "1.0",
    httpPort: null,
    startedAt: "2026-12-15T10:00:00.000Z",
    embedBacklog: 0,
    deviceId: "d".repeat(43),
    memories: { total: 0, byScope: [] },
  };

  it("runs hello then authenticate and then serves typed calls", async () => {
    const daemon = await fake({ onMethod: (request, socket) => socket.write(encodeFrame(resultResponse(request.id, status))) });
    const client = await connect(daemon);
    const result = await client.call("daemon.status", {});
    expect(client.daemonVersion).toBe("0.1.0");
    expect(result.pid).toBe(4242);
    expect(daemon.received.map((r) => r.method)).toEqual(["hello", "authenticate", "daemon.status"]);
  });

  it("never sends authenticate or a method to a server whose proof is wrong", async () => {
    const daemon = await fake({ wrongProof: true });
    await expect(connectDaemon({ socketPath: daemon.socketPath, token: TOKEN })).rejects.toThrow(/proof/i);
    expect(daemon.received.map((r) => r.method)).toEqual(["hello"]);
  });

  it("surfaces the daemon's message on a protocol mismatch", async () => {
    const daemon = await fake({ mismatch: true });
    await expect(connectDaemon({ socketPath: daemon.socketPath, token: TOKEN })).rejects.toThrow(/facta upgrade/);
  });

  it("rejects a result that does not match the method's schema", async () => {
    const daemon = await fake({ onMethod: (request, socket) => socket.write(encodeFrame(resultResponse(request.id, { pid: "nope" }))) });
    const client = await connect(daemon);
    await expect(client.call("daemon.status", {})).rejects.toThrow(/does not match/);
  });

  it("turns an error response into a DaemonCallError carrying the code", async () => {
    const daemon = await fake({
      onMethod: (request, socket) => socket.write(encodeFrame(errorResponse(request.id, JsonRpcCode.refused, "no scope"))),
    });
    const client = await connect(daemon);
    const error = await client.call("daemon.status", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonCallError);
    expect((error as DaemonCallError).code).toBe(JsonRpcCode.refused);
    expect((error as DaemonCallError).message).toBe("no scope");
  });

  it("gives each request its own id and matches out-of-order responses", async () => {
    const held: Received[] = [];
    const daemon = await fake({
      onMethod: (request, socket) => {
        held.push(request);
        if (held.length < 2) return;
        for (const r of [...held].reverse()) socket.write(encodeFrame(resultResponse(r.id, { ...status, pid: Number(r.id) })));
      },
    });
    const client = await connect(daemon);
    const [a, b] = await Promise.all([client.call("daemon.status", {}), client.call("daemon.status", {})]);
    const ids = held.map((r) => r.id);
    expect(new Set(ids).size).toBe(2);
    expect([a.pid, b.pid]).toEqual(ids);
  });

  it("rejects pending calls and later calls when the connection closes", async () => {
    const daemon = await fake({ onMethod: (_request, socket) => socket.destroy() });
    const client = await connect(daemon);
    await expect(client.call("daemon.status", {})).rejects.toBeInstanceOf(DaemonConnectionClosedError);
    await expect(client.call("daemon.status", {})).rejects.toThrow(/closed/);
  });

  it("reports `closed` once the connection is gone, and not before", async () => {
    const daemon = await fake({ onMethod: (_request, socket) => socket.destroy() });
    const client = await connect(daemon);
    expect(client.closed).toBe(false);
    await client.call("daemon.status", {}).catch(() => undefined);
    expect(client.closed).toBe(true);
  });

  it("reports `closed` after close()", async () => {
    const daemon = await fake();
    const client = await connect(daemon);
    client.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.closed).toBe(true);
  });

  it("gives up with DaemonConnectionError when the server never answers hello", async () => {
    const daemon = await fake({ silentHello: true });
    await expect(connectDaemon({ socketPath: daemon.socketPath, token: TOKEN, handshakeTimeoutMs: 50 })).rejects.toBeInstanceOf(
      DaemonConnectionError,
    );
  });

  it("rejects a malformed hello reply with DaemonConnectionError, not a ZodError", async () => {
    const daemon = await fake({ badHello: true });
    await expect(connectDaemon({ socketPath: daemon.socketPath, token: TOKEN })).rejects.toBeInstanceOf(DaemonConnectionError);
    expect(daemon.received.map((r) => r.method)).toEqual(["hello"]);
  });

  it("says the connection closed when the server closes it during the handshake", async () => {
    const daemon = await fake({ closeOnHello: true });
    const error = await connectDaemon({ socketPath: daemon.socketPath, token: TOKEN }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonConnectionClosedError);
    expect(error).toBeInstanceOf(DaemonConnectionError);
    expect((error as Error).name).toBe("DaemonConnectionClosedError");
    expect((error as Error).message).toBe("The connection to the Facta daemon closed");
  });

  it("does not say the connection closed for an invalid hello reply", async () => {
    const daemon = await fake({ badHello: true });
    const error = await connectDaemon({ socketPath: daemon.socketPath, token: TOKEN }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(DaemonConnectionClosedError);
  });

  it("rejects when nothing listens on the socket", async () => {
    await expect(connectDaemon({ socketPath: join(tmpdir(), "f-missing.sock"), token: TOKEN })).rejects.toThrow();
  });
});
