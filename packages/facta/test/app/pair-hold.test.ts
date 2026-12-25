import { describe, expect, it } from "vitest";
import type { PairingMailbox, Crypto } from "../../src/core/ports/index.ts";
import { startGroup } from "./sync/replica.ts";
import { relaySettings, RELAY_URL, runPairing, screen, usePairingWorld, type Side } from "./pairing-world.ts";

/* A joiner that agreed to discard its own group: nothing may register it until pairing ends. */

const opIds = async ({ replica }: Side) => (await replica.store.ops.since({}, 1000)).ops.map((op) => op.opId);

describe("a joiner that gives up its own group", () => {
  const world = usePairingWorld();

  async function joinerWithGroup() {
    const a = await world.host();
    const j = await world.side();
    await startGroup(j.replica);
    return { a, j };
  }

  it("holds off registration before it answers the mailbox", async () => {
    const { a, j } = await joinerWithGroup();
    const settings = relaySettings();
    const mailbox = j.deps().mailbox;
    const heldAtCommit: number[] = [];
    const watching: PairingMailbox = {
      ...mailbox,
      putSlot: (id, slot, body) => {
        if (slot === "j-commit") heldAtCommit.push(settings.held.length);
        return mailbox.putSlot(id, slot, body);
      },
    };

    await runPairing(a, j, { j: { mailbox: watching }, settings });

    expect(heldAtCommit).toEqual([1]);
    expect(settings).toMatchObject({ held: [RELAY_URL], restored: 0 });
  });

  it("stops before its identity is sent when its group was registered meanwhile", async () => {
    const { a, j } = await joinerWithGroup();
    const before = await opIds(a);
    const settings = relaySettings();
    const registers = screen(async () => {
      await j.replica.restart().registerGroup();
      return true;
    });

    const pairing = runPairing(a, j, { screenJ: registers, settings });

    await expect(pairing).rejects.toThrow("This device already belongs to a sync group.");
    expect(await opIds(a)).toEqual(before);
    expect(settings).toMatchObject({ saved: [], restored: 1 });
  });

  it("puts the earlier settings back when pairing ends early", async () => {
    const { a, j } = await joinerWithGroup();
    const settings = relaySettings();

    await runPairing(a, j, { screenJ: screen(async () => false), settings });

    expect(settings).toMatchObject({ held: [RELAY_URL], restored: 1 });
  });

  it("keeps the pause and says how to go on once the group is discarded", async () => {
    const { a, j } = await joinerWithGroup();
    const settings = relaySettings();
    const crypto: Crypto = {
      ...j.replica.crypto,
      unwrapKey: async () => {
        throw new Error("the key file cannot be written");
      },
    };

    await expect(runPairing(a, j, { j: { crypto }, settings })).rejects.toThrow('"facta join"');

    expect(j.replica.crypto.group()).toBeNull();
    expect(settings).toMatchObject({ restored: 0, resumed: 0 });
  });
});
