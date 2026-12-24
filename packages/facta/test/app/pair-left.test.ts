import { describe, expect, it } from "vitest";
import type { PairSync } from "../../src/app/pairing-channel.ts";
import { TransportError, type Crypto, type PairingMailbox } from "../../src/core/ports/index.ts";
import { startGroup } from "./sync/replica.ts";
import { relaySettings, RELAY_URL, runPairing, screen, until, usePairingWorld, type Side } from "./pairing-world.ts";

/*
 * A pairing that ends early. Once `j-identity` has left, the other device may have added this one,
 * so the pause stays and the user is told how to go on, and how to give up.
 */

const unwritable = (side: Side): Crypto => ({
  ...side.replica.crypto,
  unwrapKey: async () => {
    throw new Error("the key file cannot be written");
  },
});

/** A's sync, whose push of the DeviceAdd never gets through. */
const cannotPush = (side: Side): PairSync => ({
  ...side.deps().sync,
  push: async () => {
    throw new TransportError("offline", "the relay could not be reached");
  },
});

/** J's mailbox, whose write of `j-identity` fails with `error`. */
function identityFails(side: Side, error: Error): PairingMailbox {
  const mailbox = side.deps().mailbox;
  return {
    ...mailbox,
    putSlot: async (id, slot, body) => {
      if (slot !== "j-identity") return mailbox.putSlot(id, slot, body);
      throw error;
    },
  };
}

describe("a join that ends after its identity was sent", () => {
  const world = usePairingWorld();

  async function sides(ownGroup: boolean) {
    const a = await world.host();
    const j = await world.side();
    if (ownGroup) await startGroup(j.replica);
    return { a, j, settings: relaySettings(), screenJ: screen() };
  }

  const keptPause = (lines: readonly string[]) => {
    const said = lines.join("\n");
    expect(said).toContain("Sync stays paused");
    expect(said).toContain('"facta pair"');
    expect(said).toContain('"facta join"');
    expect(said).toContain('"sync.pendingJoin"');
  };

  it.each([false, true])("keeps the pause when the other side fails to add it (own group: %s)", async (ownGroup) => {
    const { a, j, settings, screenJ } = await sides(ownGroup);

    await expect(runPairing(a, j, { a: { sync: cannotPush(a) }, settings, screenJ })).rejects.toThrow("received no keys");

    await until(() => screenJ.lines.length > 0); // J ends on A's abort, after A has failed
    expect(settings).toMatchObject({ held: [RELAY_URL], restored: 0, resumed: 0 });
    keptPause(screenJ.lines);
    expect(j.replica.crypto.group() !== null).toBe(ownGroup); // its own group is only given up for a grant
  });

  it("saves the pause before the identity leaves", async () => {
    const { a, j, settings } = await sides(false);
    const mailbox = j.deps().mailbox;
    const heldAtIdentity: number[] = [];
    const watching: PairingMailbox = {
      ...mailbox,
      putSlot: (id, slot, body) => {
        if (slot === "j-identity") heldAtIdentity.push(settings.held.length);
        return mailbox.putSlot(id, slot, body);
      },
    };

    await runPairing(a, j, { j: { mailbox: watching }, settings });

    expect(heldAtIdentity).toEqual([1]);
  });

  it("keeps the pause when the grant cannot be taken up", async () => {
    const { a, j, settings, screenJ } = await sides(false);

    await expect(runPairing(a, j, { j: { crypto: unwritable(j) }, settings, screenJ })).rejects.toThrow("cannot be written");

    expect(settings).toMatchObject({ restored: 0, resumed: 0 });
    keptPause(screenJ.lines);
  });

  it("keeps it when the answer to the identity's write was lost", async () => {
    const { a, j, settings, screenJ } = await sides(false);
    const lost = identityFails(j, new TransportError("offline", "away"));

    await expect(runPairing(a, j, { j: { mailbox: lost }, settings, screenJ })).rejects.toThrow("away");

    expect(settings.restored).toBe(0);
    keptPause(screenJ.lines);
  });
});

describe("a join that ends before its identity was sent", () => {
  const world = usePairingWorld();

  it.each([false, true])("puts the earlier state back and says nothing (own group: %s)", async (ownGroup) => {
    const a = await world.host();
    const j = await world.side();
    if (ownGroup) await startGroup(j.replica);
    const settings = relaySettings();
    const screenJ = screen(async () => false);

    await runPairing(a, j, { screenJ, settings });

    expect(settings).toMatchObject({ saved: [], restored: 1 });
    expect(screenJ.lines).toEqual([]);
  });
});
