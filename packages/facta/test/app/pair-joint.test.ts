import { describe, expect, it } from "vitest";
import { pairInitiator } from "../../src/app/pair.ts";
import { readCaughtUp } from "../../src/app/retention.ts";
import { registeredOrigin, saveRegisteredOrigin } from "../../src/app/sync/relay-origin.ts";
import { createSyncService } from "../../src/app/sync/index.ts";
import { TransportError, type Crypto } from "../../src/core/ports/index.ts";
import { CTX, SCOPE, startGroup } from "./sync/replica.ts";
import { DAY_MS, statusOf } from "./snapshot/support.ts";
import { RELAY_URL, runPairing, screen, usePairingWorld, type Side } from "./pairing-world.ts";

/* Where pairing meets the stored relay origin (#33), retention (#34) and snapshots (#35). */

const OLD = "https://old.example.com";
const originOf = ({ replica }: Side) => registeredOrigin(replica.store);
const remember = async ({ replica }: Side, text: string) =>
  (await replica.memory.remember(CTX, { text, scope: SCOPE, source: "manual" })).id;
const caughtUp = ({ replica }: Side) => readCaughtUp(replica.store, replica.syncGroupId(), replica.clock.wallMs());

describe("a join and the relay its group is on", () => {
  const world = usePairingWorld();

  it("stores the origin, and the next sync runs against it and no other", async () => {
    const a = await world.host();
    const j = await world.side();

    await runPairing(a, j);

    expect(await originOf(j)).toBe(RELAY_URL);
    const id = await remember(a, "Written after the join");
    await a.replica.sync.syncOnce();
    await createSyncService(j.replica.deps()).syncOnce();
    expect((await j.replica.store.memories.get(id))?.content?.text).toBe("Written after the join");
    const elsewhere = createSyncService({ ...j.replica.deps(), relayOrigin: OLD });
    await expect(elsewhere.syncOnce()).rejects.toThrow("changing relays is not supported");
    expect(await caughtUp(j)).toBe(true);
  });

  it("stores it with the group, also when the first sync then fails", async () => {
    const a = await world.host();
    const j = await world.side();
    const sync = {
      ...j.deps().sync,
      pull: async () => {
        throw new TransportError("offline", "away");
      },
    };

    const run = await runPairing(a, j, { j: { sync } });

    expect(run.j).toMatchObject({ status: "unchecked" });
    expect(await originOf(j)).toBe(RELAY_URL);
    expect(await caughtUp(j)).toBe(false); // nothing was pulled, so nothing may be cleaned
  });

  it("clears the origin of the group it discards", async () => {
    const a = await world.host();
    const j = await world.side();
    await startGroup(j.replica);
    await saveRegisteredOrigin(j.replica.store, OLD);
    const crypto: Crypto = {
      ...j.replica.crypto,
      unwrapKey: async () => {
        throw new Error("the key file cannot be written");
      },
    };

    await expect(runPairing(a, j, { j: { crypto } })).rejects.toThrow('"facta join"');

    expect(j.replica.crypto.group()).toBeNull();
    expect(await originOf(j)).toBeUndefined();
  });

  it("refuses to pair before a code is shown when the group is on another relay", async () => {
    const a = await world.host();
    await saveRegisteredOrigin(a.replica.store, OLD);
    const shown = screen();

    await expect(pairInitiator(a.deps(), shown.ui)).rejects.toThrow("changing relays is not supported");

    expect(shown.codes).toEqual([]);
  });

  it("confirms an unknown origin with the relay and then pairs", async () => {
    const a = await world.host();
    await saveRegisteredOrigin(a.replica.store, ""); // a group from before the origin was stored
    const j = await world.side();

    const run = await runPairing(a, j);

    expect(run.a).toMatchObject({ status: "paired" });
    expect(await originOf(a)).toBe(RELAY_URL);
  });
});

describe("a join through a snapshot", () => {
  const world = usePairingWorld();

  it("bootstraps, passes the check and counts as caught up", async () => {
    const a = await world.host();
    const j = await world.side();
    const old = await remember(a, "In the snapshot");
    await a.replica.sync.syncOnce();
    a.replica.clock.advance(31 * DAY_MS);
    j.replica.clock.advance(31 * DAY_MS);
    await a.replica.sync.syncOnce();
    expect((await statusOf(a.replica)).snapshot.lastProducedAt).not.toBeNull();

    const run = await runPairing(a, j);

    expect(run.j).toMatchObject({ status: "paired" });
    expect(run.settings.resumed).toBe(1);
    expect((await statusOf(j.replica)).snapshot.lastBootstrapAt).not.toBeNull();
    expect((await j.replica.store.memories.get(old))?.content?.text).toBe("In the snapshot");
    expect(await caughtUp(j)).toBe(true);
  });
});
