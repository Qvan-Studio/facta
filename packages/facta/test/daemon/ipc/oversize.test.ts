import { afterEach, describe, expect, it } from "vitest";
import type { MemoryService } from "../../../src/app/index.ts";
import type { Logger } from "../../../src/daemon/log.ts";
import { connectDaemon, type DaemonClient } from "../../../src/ipc/client.ts";
import { MAX_FRAME_BYTES } from "../../../src/ipc/framing.ts";
import { JsonRpcCode, resultResponse } from "../../../src/ipc/jsonrpc.ts";
import { HISTORY_ID, historyOf, type FakeHistory } from "../../helpers/history-result.ts";
import { RawConnection } from "../../helpers/raw-client.ts";
import { startTestDaemon, type StartTestDaemonOptions, type TestDaemon } from "../../helpers/test-daemon.ts";

const REFUSED = { code: JsonRpcCode.refused, message: "The result is too large to return" };
const CTX = { agent: "cli" };
const HISTORY_PARAMS = { ctx: CTX, id: HISTORY_ID };

const serving = (result: FakeHistory): Partial<MemoryService> => ({ history: async () => result });

/** The text length that makes the encoded reply to request `id` exactly MAX_FRAME_BYTES bytes. */
function textLengthAtLimit(id: number): number {
  return MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify(resultResponse(id, historyOf(""))));
}

describe("oversize replies", () => {
  const daemons: TestDaemon[] = [];
  const open: Array<{ close(): void } | { destroy(): void }> = [];
  afterEach(async () => {
    for (const c of open.splice(0)) "destroy" in c ? c.destroy() : c.close();
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
  });

  async function start(options: StartTestDaemonOptions): Promise<TestDaemon> {
    const daemon = await startTestDaemon(options);
    daemons.push(daemon);
    return daemon;
  }

  async function client(options: StartTestDaemonOptions): Promise<DaemonClient> {
    const daemon = await start(options);
    const connected = await connectDaemon({ socketPath: daemon.socketPath, token: daemon.token });
    open.push(connected);
    return connected;
  }

  async function raw(services: Partial<MemoryService>): Promise<RawConnection> {
    const daemon = await start({ services });
    const connection = await RawConnection.open(daemon.socketPath);
    open.push(connection);
    await connection.handshake(daemon.token);
    return connection;
  }

  it("refuses a result over the frame limit and keeps serving the connection", async () => {
    const connected = await client({ services: serving(historyOf("x".repeat(MAX_FRAME_BYTES))) });
    await expect(connected.call("memory.history", HISTORY_PARAMS)).rejects.toMatchObject(REFUSED);
    expect(await connected.call("daemon.status", {})).toMatchObject({ pid: process.pid });
  });

  it("does not disturb a call that is in progress on the same connection", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const connected = await client({
      services: {
        ...serving(historyOf("x".repeat(MAX_FRAME_BYTES))),
        recall: async () => {
          await gate;
          return { memories: [], warnings: [] };
        },
      },
    });
    const slow = connected.call("memory.recall", { ctx: CTX, query: "q" });
    slow.catch(() => undefined); // awaited below
    await expect(connected.call("memory.history", HISTORY_PARAMS)).rejects.toMatchObject(REFUSED);
    release();
    expect(await slow).toEqual({ memories: [], warnings: [] });
  });

  it("counts bytes, not characters", async () => {
    const result = historyOf("é".repeat(MAX_FRAME_BYTES * 0.6));
    expect(JSON.stringify(result).length).toBeLessThan(MAX_FRAME_BYTES);
    const connected = await client({ services: serving(result) });
    await expect(connected.call("memory.history", HISTORY_PARAMS)).rejects.toMatchObject(REFUSED);
  });

  it.each([
    ["sends a reply of exactly the frame limit", 0],
    ["refuses a reply one byte over the frame limit", 1],
  ])("%s", async (_name, extra) => {
    const id = 3;
    const connection = await raw(serving(historyOf("x".repeat(textLengthAtLimit(id) + extra))));
    const before = connection.bytesReceived;
    connection.send({ jsonrpc: "2.0", id, method: "memory.history", params: HISTORY_PARAMS });
    const response = await connection.response(id);
    if (extra === 0) {
      expect(response).toHaveProperty("result");
      expect(connection.bytesReceived - before).toBe(MAX_FRAME_BYTES + 1); // the newline
    } else {
      expect(response).toMatchObject({ error: REFUSED });
    }
  });

  it("logs the method name and nothing of the content", async () => {
    const warnings: unknown[][] = [];
    const log: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (...args) => void warnings.push(args),
      error: () => undefined,
      child: () => log,
    };
    const connected = await client({ log, services: serving(historyOf("z".repeat(MAX_FRAME_BYTES))) });
    await expect(connected.call("memory.history", HISTORY_PARAMS)).rejects.toMatchObject(REFUSED);
    expect(warnings).toEqual([["result too large", { method: "memory.history" }]]);
  });

  it("answers with an internal error when the result cannot be encoded", async () => {
    const unencodable = { versions: [1n], events: [] } as unknown as FakeHistory;
    const connected = await client({ services: serving(unencodable) });
    await expect(connected.call("memory.history", HISTORY_PARAMS)).rejects.toMatchObject({ code: JsonRpcCode.internalError });
    expect(await connected.call("daemon.status", {})).toMatchObject({ pid: process.pid });
  });
});
