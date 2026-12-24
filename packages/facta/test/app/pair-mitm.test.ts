import { describe, expect, it } from "vitest";
import { createMemoryRelay } from "../../src/adapters/transport-memory/index.ts";
import { pairJoiner } from "../../src/app/join.ts";
import { pairInitiator } from "../../src/app/pair.ts";
import type { PairingMailbox, PairingSlot } from "../../src/core/ports/index.ts";
import { relaySettings, RELAY_URL, screen, until, usePairingWorld, type Side } from "./pairing-world.ts";

/*
 * "The wrong device answers": an attacker sits between two mailboxes, playing the joiner to A and
 * the initiator to J with its own keys. This attacker takes what its one try gives. One that tries
 * many ciphertexts is not covered, and would get through: the open problem in docs/design.md
 * ("Pairing").
 */

async function take<S extends PairingSlot>(box: PairingMailbox, id: string, slot: S) {
  for (;;) {
    const message = await box.getSlot(id, slot);
    if (message !== null && typeof message !== "string") return message;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

async function manInTheMiddle(mallory: Side, toA: PairingMailbox, idA: string, toJ: PairingMailbox, idJ: string) {
  const { pairing } = mallory.replica.crypto;
  const own = pairing.newEphemeral();
  const nonce = pairing.newNonce();
  await toA.putSlot(idA, "j-commit", { v: 1, commitment: pairing.commitment(own.kemPublicKey, nonce) });
  await take(toJ, idJ, "j-commit");
  await toJ.putSlot(idJ, "a-reveal", { v: 1, nonce: pairing.newNonce() });
  await take(toA, idA, "a-reveal");
  await toA.putSlot(idA, "j-reveal", { v: 1, kemPublicKey: own.kemPublicKey, nonce });
  const joiner = await take(toJ, idJ, "j-reveal");
  await take(toA, idA, "a-encap");
  await toJ.putSlot(idJ, "a-encap", { v: 1, cipherText: pairing.encapsulate(joiner.kemPublicKey).cipherText });
}

describe("pairing with the wrong device answering", () => {
  const world = usePairingWorld();

  it("shows two different codes, and both sides abort with nothing shared", async () => {
    const a = await world.host();
    const j = await world.side();
    const mallory = await world.side();
    const before = (await a.replica.store.ops.since({}, 100)).ops.map((op) => op.opId);
    const toA = a.deps().mailbox;
    const toJ = createMemoryRelay().transportFor({ deviceId: "m", syncGroupId: "m" }).pairing;
    const { mailboxId: idJ } = await toJ.createMailbox();

    const shown: string[] = [];
    // A person comparing the two screens: yes only when both show the same digits.
    const compare = async (sas: string): Promise<boolean> => {
      shown.push(sas);
      await until(() => shown.length === 2);
      return shown[0] === shown[1];
    };
    const [screenA, screenJ] = [screen(compare), screen(compare)];
    const initiator = pairInitiator(a.deps(), screenA.ui);
    await until(() => screenA.codes.length > 0);
    const idA = screenA.codes[0] as string;
    const joiner = pairJoiner({ ...j.deps(), mailbox: toJ, deviceName: "desktop", relay: relaySettings() }, screenJ.ui, {
      code: idJ,
      relayUrl: RELAY_URL,
    });
    await manInTheMiddle(mallory, toA, idA, toJ, idJ);

    const aborted = { status: "aborted", reason: "codes-dont-match" };
    expect(await initiator).toEqual(aborted);
    expect(await joiner).toEqual(aborted);
    expect(screenA.sas[0]).not.toBe(screenJ.sas[0]);
    expect((await a.replica.store.ops.since({}, 100)).ops.map((op) => op.opId)).toEqual(before);
    for (const [box, id] of [[toA, idA], [toJ, idJ]] as const) {
      expect(await box.getSlot(id, "j-identity")).toBeNull();
      expect(await box.getSlot(id, "a-grant")).toBeNull();
    }
    expect(await toA.getSlot(idA, "a-abort")).toEqual({ v: 1, reason: "codes-dont-match" });
    expect(await toJ.getSlot(idJ, "j-abort")).toEqual({ v: 1, reason: "codes-dont-match" });
    expect(j.replica.crypto.group()).toBeNull();
  });
});
