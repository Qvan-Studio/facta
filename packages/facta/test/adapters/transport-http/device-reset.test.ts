import { describe, expect, it } from "vitest";
import { removeDevices } from "../../../src/app/device-remove.ts";
import { resetDevice, type ResetOptions } from "../../../src/app/device-reset.ts";
import type { SyncParts } from "../../../src/app/sync-parts.ts";
import { memoryOf } from "../../app/command-parts.ts";
import { CTX, enroll, makeReplica, SCOPE, startGroup, type Connect, type Replica } from "../../app/sync/replica.ts";
import { httpTransport, useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

/* `resetDevice` over the real relay, which checks who may sign, write and ask. */

const HOUR = 3_600_000;
const OPTIONS: ResetOptions = { force: true, localConfirmed: false, time: String };

describe("device reset over the real relay", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const tempDir = useTempDirs();

  async function group() {
    const { url } = await relays();
    const connect: Connect = ({ deviceId, syncGroupId, crypto }) =>
      httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });
    const replica = async (): Promise<Replica> => makeReplica(await tempDir(), connect, Date.now());
    const [a, b] = [await replica(), await replica()];
    await startGroup(a);
    await a.sync.registerGroup();
    await enroll(a, b);
    await b.sync.syncOnce();
    await a.sync.syncOnce(); // the wrap of the epoch for B leaves before the clock jumps
    a.clock.setWallMs(Date.now() + HOUR);
    await write(a, "written ahead");
    await a.sync.syncOnce();
    a.clock.setWallMs(Date.now() + 1_000);
    const parts: SyncParts = {
      relayUrl: "https://relay.example.com",
      store: a.store,
      crypto: a.crypto,
      clock: a.clock,
      connect: (syncGroupId) => connect({ deviceId: a.crypto.device().deviceId, syncGroupId, crypto: a.crypto }),
      log: () => undefined,
    };
    return { a, b, parts };
  }

  const write = async (on: Replica, text: string) => void (await memoryOf(on).remember(CTX, { text, scope: SCOPE, source: "manual" }));

  it("enrolls the new id and cuts the old one off", async () => {
    const { a, b, parts } = await group();
    const oldTransport = a.transport;

    const result = await resetDevice(parts, OPTIONS);

    expect(result.deviceId).not.toBe(a.deviceId);
    await expect(oldTransport.pullHeaders({}, 1)).rejects.toMatchObject({ kind: "unauthorized" });
    await b.sync.syncOnce();
    expect(b.crypto.currentEpochId()).toBe(a.crypto.currentEpochId());
    expect(await b.store.sync.rejected(5)).toEqual([]);
  });

  it("resumes after a kill that left the new id's own write first", async () => {
    const { a, parts } = await group();
    const dies = {
      ...a.crypto,
      createEpoch: async (): Promise<string> => {
        throw new Error("killed");
      },
    };
    await expect(resetDevice({ ...parts, crypto: dies }, OPTIONS)).rejects.toThrow("killed");
    a.clock.advance(1_000); // a daemon starts later than the pull that wrote the last trust op
    await write(a, "written by the daemon meanwhile");

    await expect(resetDevice(parts, OPTIONS)).resolves.toMatchObject({ kind: "done" });
    expect(await a.store.sync.outboxCount(a.crypto.device().deviceId)).toBe(0);
  });

  it("says that another device removed this one meanwhile, and keeps the old key", async () => {
    const { a, b, parts } = await group();
    const dies = {
      ...a.crypto,
      createEpoch: async (): Promise<string> => {
        throw new Error("killed");
      },
    };
    await expect(resetDevice({ ...parts, crypto: dies }, OPTIONS)).rejects.toThrow("killed");
    await b.sync.syncOnce();
    b.clock.setWallMs(Date.now() + 2_000);
    const deps = { store: b.store, crypto: b.crypto, clock: b.clock, deviceId: b.deviceId, syncGroupId: b.syncGroupId() };
    await removeDevices({ ...deps, log: () => undefined, sync: b.sync }, [a.deviceId]);

    await expect(resetDevice(parts, OPTIONS)).rejects.toThrow("Another device removed this one meanwhile.");

    expect(a.crypto.pendingDeviceReset()).not.toBeNull();
  });
});
