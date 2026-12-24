import { describe, expect, it } from "vitest";
import { createHttpTransport } from "../../../src/adapters/transport-http/transport-http.ts";
import { TransportError } from "../../../src/core/ports/index.ts";
import { cutsAnswer, stalls, trickles, useFaultyServers } from "../../support/faulty-server.ts";
import type { Replica } from "../sync/replica.ts";
import { useWorld, write } from "../sync/world.ts";
import { joined, produce, spyOn, statusOf, syncOver } from "./support.ts";

/** `of`'s transport, downloading snapshots from the server at `url` with a short limit. */
function downloadingFrom(of: Replica, url: string) {
  const http = createHttpTransport({
    baseUrl: url,
    syncGroupId: of.syncGroupId(),
    deviceId: of.deviceId,
    sign: (message) => of.crypto.sign(message),
    nowMs: () => of.clock.wallMs(),
    nonce: () => "AAAAAAAAAAAAAAAAAAAAAA",
    downloadTimeoutMs: 100,
  });
  return spyOn(of.transport, { getSnapshot: (id) => http.getSnapshot(id) }).transport;
}

describe("a snapshot download that begins and does not finish", () => {
  const world = useWorld();
  const serve = useFaultyServers();

  async function listed() {
    const { a } = await world.pair();
    await write(a, "Use pnpm here");
    await a.sync.syncOnce();
    await produce(a);
    return { a, c: await joined(a, () => world.replica()) };
  }

  it.each([
    ["stops sending in the middle", stalls],
    ["sends too slowly", trickles],
    ["drops the connection in the middle", cutsAnswer],
  ])("is given up after five tries when the relay %s, and not asked for again", async (_name, handler) => {
    const { c } = await listed();
    const server = await serve(handler);
    const sync = syncOver(c, downloadingFrom(c, server.url));
    for (let cycle = 0; cycle < 9; cycle += 1) await sync.syncOnce();

    expect(server.hits()).toBe(5);
    expect((await statusOf(c)).snapshot.lastRejection).toBe("unavailable");
  });

  it("counts an interrupted body fetch too, when nothing was stored", async () => {
    const { c } = await listed();
    let tried = 0;
    const cut = () => {
      tried += 1;
      return Promise.reject(new TransportError("offline", "made up", undefined, undefined, undefined, "cut-off"));
    };
    let downloads = 0;
    const inner = c.transport;
    const spy = spyOn(inner, { getBody: cut, getSnapshot: (id) => ((downloads += 1), inner.getSnapshot(id)) });
    const sync = syncOver(c, spy.transport);
    for (let cycle = 0; cycle < 9; cycle += 1) await sync.pull().catch(() => undefined);

    expect(tried).toBeGreaterThan(0);
    // The first cycle stores what needs no content, which is progress; five tries without any follow.
    expect(downloads).toBe(6);
  });
});
