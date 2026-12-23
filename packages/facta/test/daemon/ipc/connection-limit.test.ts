import { afterEach, describe, expect, it } from "vitest";
import { HANDSHAKE_TIMEOUT_MS, MAX_CONNECTIONS, MAX_REFUSED_CONNECTIONS } from "../../../src/daemon/limits.ts";
import type { Logger } from "../../../src/daemon/log.ts";
import { connectDaemon, DaemonCallError, type DaemonClient } from "../../../src/ipc/client.ts";
import { JsonRpcCode } from "../../../src/ipc/jsonrpc.ts";
import { waitUntil } from "../../helpers/process.ts";
import { RawConnection } from "../../helpers/raw-client.ts";
import { startTestDaemon, type TestDaemon } from "../../helpers/test-daemon.ts";
import { startMcpHarness, type McpHarness } from "../../mcp/harness.ts";

const MESSAGE = "The Facta daemon has too many open connections. Close an agent session and try again.";
const TOO_MANY = { name: "DaemonCallError", code: JsonRpcCode.unavailable, message: MESSAGE };
const WAIT_MS = 3_000;

function capturingLogger(): { log: Logger; warnings: unknown[][] } {
  const warnings: unknown[][] = [];
  const log: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (...args) => void warnings.push(args),
    error: () => undefined,
    child: () => log,
  };
  return { log, warnings };
}

describe("connection limit", () => {
  const daemons: TestDaemon[] = [];
  const clients: DaemonClient[] = [];
  const raws: RawConnection[] = [];
  const harnesses: McpHarness[] = [];
  afterEach(async () => {
    await Promise.all(harnesses.splice(0).map((h) => h.close()));
    for (const client of clients.splice(0)) client.close();
    for (const raw of raws.splice(0)) raw.destroy();
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
  });

  async function connectTo(daemon: TestDaemon, protocolVersion?: string): Promise<DaemonClient> {
    const client = await connectDaemon({
      socketPath: daemon.socketPath,
      token: daemon.token,
      ...(protocolVersion === undefined ? {} : { protocolVersion }),
    });
    clients.push(client);
    return client;
  }

  /** A daemon holding MAX_CONNECTIONS authenticated clients; unauthenticated ones would time out. */
  async function startFullDaemon(): Promise<{ daemon: TestDaemon; full: DaemonClient[]; warnings: unknown[][] }> {
    const { log, warnings } = capturingLogger();
    const daemon = await startTestDaemon({ log });
    daemons.push(daemon);
    const full: DaemonClient[] = [];
    for (let i = 0; i < MAX_CONNECTIONS; i++) full.push(await connectTo(daemon));
    return { daemon, full, warnings };
  }

  async function openRaw(daemon: TestDaemon): Promise<RawConnection> {
    const raw = await RawConnection.open(daemon.socketPath);
    raws.push(raw);
    return raw;
  }

  it("tells one client too many why, logs it once and keeps the open ones working", async () => {
    const { daemon, full, warnings } = await startFullDaemon();
    await expect(connectTo(daemon)).rejects.toMatchObject(TOO_MANY);
    await expect(connectTo(daemon)).rejects.toBeInstanceOf(DaemonCallError);
    expect(warnings).toEqual([
      ["connection limit reached", { connections: MAX_CONNECTIONS }],
      ["connection limit reached", { connections: MAX_CONNECTIONS }],
    ]);
    for (const client of [full[0], full.at(-1)]) {
      expect(await client?.call("daemon.status", {})).toMatchObject({ pid: process.pid });
    }
  });

  it("accepts a new client after one of the open ones closes", async () => {
    const { daemon, full } = await startFullDaemon();
    await expect(connectTo(daemon)).rejects.toMatchObject(TOO_MANY);
    full[0]?.close();
    let next: DaemonClient | undefined;
    const connected = await waitUntil(async () => {
      next = await connectTo(daemon).catch(() => undefined);
      return next !== undefined;
    }, WAIT_MS);
    expect(connected).toBe(true);
    expect(await next?.call("daemon.status", {})).toMatchObject({ pid: process.pid });
  });

  it("reports a protocol mismatch rather than the limit", async () => {
    const { daemon } = await startFullDaemon();
    await expect(connectTo(daemon, "9.0")).rejects.toMatchObject({ code: JsonRpcCode.protocolMismatch });
  });

  it("lets only a few refused connections wait for their hello", async () => {
    const { daemon, warnings } = await startFullDaemon();
    let closed = 0;
    const waiting: RawConnection[] = [];
    for (let i = 0; i < MAX_REFUSED_CONNECTIONS; i++) {
      const raw = await openRaw(daemon);
      void raw.closed.then(() => closed++);
      waiting.push(raw);
    }
    expect(await waitUntil(() => warnings.length === MAX_REFUSED_CONNECTIONS, WAIT_MS)).toBe(true);

    const extra = await openRaw(daemon);
    await extra.waitClosed();
    expect(extra.bytesReceived).toBe(0);
    expect(closed).toBe(0);

    // Once the waiting ones are gone, the next client is answered again.
    for (const raw of waiting) raw.destroy();
    const answered = await waitUntil(
      async () => (await connectTo(daemon).catch((e: unknown) => e)) instanceof DaemonCallError,
      WAIT_MS,
    );
    expect(answered).toBe(true);
  });

  it("stops without waiting for refused connections to time out", async () => {
    const { daemon, warnings } = await startFullDaemon();
    // Left alone, these close only when the handshake timer fires, HANDSHAKE_TIMEOUT_MS after opening.
    const openedAt = Date.now();
    const first = await openRaw(daemon);
    const second = await openRaw(daemon);
    expect(await waitUntil(() => warnings.length === 2, WAIT_MS)).toBe(true);

    daemons.splice(daemons.indexOf(daemon), 1);
    await daemon.stop();
    expect(Date.now() - openedAt).toBeLessThan(HANDSHAKE_TIMEOUT_MS - 500);
    await Promise.all([first.waitClosed(), second.waitClosed()]);
  });

  it("shows the message in the MCP tool result without starting a daemon", async () => {
    const { daemon } = await startFullDaemon();
    // The harness throws from spawnDaemon, so an autostart attempt would change the message.
    const harness = await startMcpHarness({ paths: daemon.paths });
    harnesses.push(harness);
    const reply = await harness.client.callTool({ name: "recall", arguments: { query: "anything" } });
    expect(reply.isError).toBe(true);
    expect(JSON.stringify(reply.content)).toContain(MESSAGE);
  });
});
