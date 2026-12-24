import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeDaemon, TOKEN, type Received } from "../helpers/fake-daemon.ts";
import {
  connectDaemon,
  DaemonCallError,
  DaemonConnectionClosedError,
  DaemonConnectionError,
  DaemonHandshakeTimeoutError,
  type DaemonClient,
} from "../../src/ipc/client.ts";
import { createFrameDecoder, encodeFrame } from "../../src/ipc/framing.ts";
import { errorResponse, JsonRpcCode, resultResponse } from "../../src/ipc/jsonrpc.ts";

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

  it("gives up with DaemonHandshakeTimeoutError when the server never answers hello", async () => {
    const daemon = await fake({ silentHello: true });
    const error = await connectDaemon({ socketPath: daemon.socketPath, token: TOKEN, handshakeTimeoutMs: 50 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonHandshakeTimeoutError);
    expect(error).toBeInstanceOf(DaemonConnectionError);
    // `isUnreachable` reads the name, so the subclass must keep it.
    expect((error as Error).name).toBe("DaemonConnectionError");
    expect((error as Error).message).toBe("The Facta daemon did not complete the handshake within 50 ms");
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
