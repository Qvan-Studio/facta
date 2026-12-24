import { describe, expect, it } from "vitest";
import { removeDevices } from "../../../src/app/device-remove.ts";
import { enroll, makeReplica, startGroup, type Connect, type Replica } from "../../app/sync/replica.ts";
import { httpTransport, useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

/* `removeDevices` over the real relay, which checks who may sign and ask. */

const connectTo =
  (url: string): Connect =>
  ({ deviceId, syncGroupId, crypto }) =>
    httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });

describe("a removed device and the real relay", { timeout: 30_000 }, () => {
  const relays = useRelays();
  const tempDir = useTempDirs();

  it("is refused on its next request", async () => {
    const connect = connectTo((await relays()).url);
    const replica = async (): Promise<Replica> => makeReplica(await tempDir(), connect, Date.now());
    const [a, c] = [await replica(), await replica()];
    await startGroup(a);
    await a.sync.registerGroup();
    await enroll(a, c);
    await c.sync.pull();
    a.clock.setWallMs(Date.now() + 1_000);

    const deps = {
      store: a.store,
      crypto: a.crypto,
      clock: a.clock,
      deviceId: a.deviceId,
      syncGroupId: a.syncGroupId(),
      log: () => undefined,
      sync: a.sync,
    };
    expect(await removeDevices(deps, [c.deviceId])).toEqual({ removed: [c.deviceId], notSent: null });

    await expect(c.transport.pullHeaders({}, 10)).rejects.toMatchObject({ kind: "unauthorized", status: 401 });
  });
});
