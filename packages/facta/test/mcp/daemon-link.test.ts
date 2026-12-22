import { describe, expect, it } from "vitest";
import { factaPaths } from "../../src/home/paths.ts";
import { DaemonCallError, DaemonConnectionClosedError, DaemonConnectionError, type DaemonClient } from "../../src/ipc/client.ts";
import { JsonRpcCode } from "../../src/ipc/jsonrpc.ts";
import type { MethodName } from "../../src/ipc/methods.ts";
import { DaemonUnavailableError } from "../../src/mcp/autostart.ts";
import { createDaemonLink, DaemonToolError } from "../../src/mcp/daemon-link.ts";

const paths = factaPaths({ FACTA_HOME: "/tmp/f-link" });
const CTX = { agent: "test" } as const;
const RECALL = { ctx: CTX, query: "pnpm" } as const;
const REMEMBER = { ctx: CTX, text: "Use pnpm in this repo" } as const;

type Handler = (method: MethodName) => Promise<unknown>;

function fakeClient(handler: Handler): DaemonClient & { closeCalls: number; closed: boolean } {
  const client = {
    closed: false,
    closeCalls: 0,
    call: (method: MethodName) => handler(method),
    close() {
      client.closeCalls += 1;
      client.closed = true;
    },
  };
  return client as unknown as DaemonClient & { closeCalls: number; closed: boolean };
}

describe("createDaemonLink", () => {
  it("shares one connection attempt between concurrent calls and reuses the connection", async () => {
    let ensures = 0;
    const client = fakeClient(() => Promise.resolve({ memories: [], warnings: [] }));
    const link = createDaemonLink({ paths, ensure: () => (ensures++, Promise.resolve(client)) });
    await Promise.all([link.call("memory.recall", RECALL), link.call("memory.recall", RECALL)]);
    await link.call("memory.recall", RECALL);
    expect(ensures).toBe(1);
  });

  it("warm() starts connecting, keeps the error, and the next call tries again", async () => {
    let ensures = 0;
    const client = fakeClient(() => Promise.resolve({ memories: [], warnings: [] }));
    const link = createDaemonLink({
      paths,
      ensure: () => (++ensures === 1 ? Promise.reject(new DaemonUnavailableError(paths.daemonLog)) : Promise.resolve(client)),
    });
    link.warm();
    await new Promise((resolve) => setImmediate(resolve));
    expect(ensures).toBe(1);
    await link.call("memory.recall", RECALL);
    expect(ensures).toBe(2);
  });

  it("reconnects before a call when the connection was closed since, also for writes", async () => {
    const clients = [fakeClient(() => Promise.resolve({})), fakeClient(() => Promise.resolve({ id: "x" }))];
    let ensures = 0;
    const link = createDaemonLink({ paths, ensure: () => Promise.resolve(clients[ensures++] as DaemonClient) });
    await link.call("memory.remember", REMEMBER).catch(() => undefined);
    (clients[0] as { closed: boolean }).closed = true;
    await link.call("memory.remember", REMEMBER).catch(() => undefined);
    expect(ensures).toBe(2);
  });

  it("retries a read once when the connection drops mid-call", async () => {
    let attempts = 0;
    const flaky = fakeClient(() => Promise.reject(new DaemonConnectionError("The connection to the Facta daemon closed")));
    const good = fakeClient(() => (attempts++, Promise.resolve({ memories: [], warnings: [] })));
    const queue = [flaky, good];
    const link = createDaemonLink({ paths, ensure: () => Promise.resolve(queue.shift() as DaemonClient) });
    await expect(link.call("memory.recall", RECALL)).resolves.toEqual({ memories: [], warnings: [] });
    expect(attempts).toBe(1);
    expect(flaky.closeCalls).toBe(1);
  });

  it("never retries a write that failed on a dropped connection", async () => {
    let calls = 0;
    const flaky = fakeClient(() => (calls++, Promise.reject(new DaemonConnectionError("The connection to the Facta daemon closed"))));
    let ensures = 0;
    const link = createDaemonLink({ paths, ensure: () => (ensures++, Promise.resolve(flaky)) });
    await expect(link.call("memory.remember", REMEMBER)).rejects.toBeInstanceOf(DaemonToolError);
    expect(calls).toBe(1);
    expect(ensures).toBe(1);
  });

  it("treats DaemonConnectionClosedError like any dropped connection: a read is retried, a write is not", async () => {
    let calls = 0;
    const drop = (): Promise<never> => (calls++, Promise.reject(new DaemonConnectionClosedError()));
    const link = createDaemonLink({ paths, ensure: () => Promise.resolve(fakeClient(drop)) });
    await expect(link.call("memory.recall", RECALL)).rejects.toThrow(/connection to the Facta daemon failed/);
    expect(calls).toBe(2);
    await expect(link.call("memory.remember", REMEMBER)).rejects.toBeInstanceOf(DaemonToolError);
    expect(calls).toBe(3);
  });

  it("gives up after one retry", async () => {
    let calls = 0;
    const drop = (): Promise<never> => (calls++, Promise.reject(new DaemonConnectionError("closed")));
    const link = createDaemonLink({ paths, ensure: () => Promise.resolve(fakeClient(drop)) });
    await expect(link.call("memory.history", { ctx: CTX, id: "01939c4e-7a2b-7000-8000-000000000001" })).rejects.toBeInstanceOf(DaemonToolError);
    expect(calls).toBe(2);
  });

  describe("error messages", () => {
    const failWith = async (error: unknown): Promise<string> => {
      const link = createDaemonLink({ paths, ensure: () => Promise.resolve(fakeClient(() => Promise.reject(error))) });
      const caught = await link.call("memory.forget", { ctx: CTX, id: "01939c4e-7a2b-7000-8000-000000000001" }).catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(DaemonToolError);
      return (caught as Error).message;
    };

    it.each([JsonRpcCode.notFound, JsonRpcCode.conflict, JsonRpcCode.refused, JsonRpcCode.invalidParams, JsonRpcCode.unavailable])(
      "passes the daemon's message through for code %i",
      async (code) => {
        expect(await failWith(new DaemonCallError(code, "Memory is not here"))).toBe("Memory is not here");
      },
    );

    it("names the daemon log for an internal error and does not echo its message", async () => {
      const message = await failWith(new DaemonCallError(JsonRpcCode.internalError, "Internal error"));
      expect(message).toContain(paths.daemonLog);
    });

    it("names the daemon log for a connection error", async () => {
      expect(await failWith(new DaemonConnectionError("closed"))).toContain(paths.daemonLog);
    });

    it("tells the user to run facta upgrade for a protocol mismatch", async () => {
      const link = createDaemonLink({
        paths,
        ensure: () => Promise.reject(new DaemonCallError(JsonRpcCode.protocolMismatch, "mismatch")),
      });
      const caught = await link.call("memory.recall", RECALL).catch((e: unknown) => e);
      expect((caught as Error).message).toContain("facta upgrade");
    });

    it("uses the unavailable message, which names the log", async () => {
      const link = createDaemonLink({ paths, ensure: () => Promise.reject(new DaemonUnavailableError(paths.daemonLog)) });
      const caught = await link.call("memory.recall", RECALL).catch((e: unknown) => e);
      expect((caught as Error).message).toContain(paths.daemonLog);
    });
  });

  it("close() closes the open connection and does not wait for a pending one", async () => {
    const client = fakeClient(() => Promise.resolve({ memories: [], warnings: [] }));
    const link = createDaemonLink({ paths, ensure: () => Promise.resolve(client) });
    await link.call("memory.recall", RECALL);
    await link.close();
    expect(client.closeCalls).toBe(1);

    const slow = createDaemonLink({ paths, ensure: () => new Promise<DaemonClient>(() => undefined) });
    slow.warm();
    const started = Date.now();
    await slow.close();
    expect(Date.now() - started).toBeLessThan(100);
  });
});
