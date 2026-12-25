import { describe, expect, it } from "vitest";
import type { PairingMailbox } from "../../src/core/ports/index.ts";
import { runPairing, screen, until, usePairingWorld } from "./pairing-world.ts";

/*
 * The order that leaves a relay in the middle one try (docs/design.md, "Why this order"): the
 * joiner's nonce, the last value the digits depend on, leaves only once the ciphertext is in.
 */

const POLLS = 20;
/** Long enough for a joiner that does not wait to get ahead of the initiator. */
const LATE_MS = 50;

describe("the order of the pairing messages", () => {
  const world = usePairingWorld();

  it("keeps the joiner's nonce back for as long as the ciphertext is missing", async () => {
    const a = await world.host();
    const j = await world.side();
    const mailbox = j.deps().mailbox;
    const written: string[] = [];
    let looks = 0;
    let released = false;
    const withheld: PairingMailbox = {
      ...mailbox,
      putSlot: (id, slot, body) => {
        written.push(slot);
        return mailbox.putSlot(id, slot, body);
      },
      getSlot: async (id, slot) => {
        if (slot !== "a-encap" || released) return mailbox.getSlot(id, slot);
        looks += 1;
        return null;
      },
    };

    const pairing = runPairing(a, j, { j: { mailbox: withheld } });
    await until(() => looks >= POLLS);
    const whileMissing = [...written];
    released = true;
    const run = await pairing;

    expect(whileMissing).toEqual(["j-commit", "j-reveal"]);
    expect(run.j).toMatchObject({ status: "paired" });
  });

  it("has everything the initiator sends before the digits written before the joiner's nonce is there", async () => {
    const a = await world.host();
    const j = await world.side();
    const [mailboxA, mailboxJ] = [a.deps().mailbox, j.deps().mailbox];
    const sentByA: string[] = [];
    const lateA: PairingMailbox = {
      ...mailboxA,
      putSlot: async (id, slot, body) => {
        if (slot === "a-encap") await new Promise((resolve) => setTimeout(resolve, LATE_MS));
        sentByA.push(slot);
        return mailboxA.putSlot(id, slot, body);
      },
    };
    const whenNonceLeft: string[][] = [];
    const watchingJ: PairingMailbox = {
      ...mailboxJ,
      putSlot: (id, slot, body) => {
        if (slot === "j-nonce") whenNonceLeft.push([...sentByA]);
        return mailboxJ.putSlot(id, slot, body);
      },
    };
    let atDigits: string[] = [];
    const screenA = screen(async () => {
      atDigits = [...sentByA];
      return true;
    });

    const run = await runPairing(a, j, { a: { mailbox: lateA }, j: { mailbox: watchingJ }, screenA });

    expect(run.a).toMatchObject({ status: "paired" });
    expect(whenNonceLeft).toEqual([["a-reveal", "a-encap"]]);
    expect(atDigits).toEqual(["a-reveal", "a-encap"]);
  });
});
