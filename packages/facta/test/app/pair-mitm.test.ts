import { describe, expect, it } from "vitest";
import { createMemoryRelay } from "../../src/adapters/transport-memory/index.ts";
import { pairJoiner } from "../../src/app/join.ts";
import { pairInitiator } from "../../src/app/pair.ts";
import type { PairingMailbox, PairingSlot } from "../../src/core/ports/index.ts";
import { relaySettings, RELAY_URL, screen, until, usePairingWorld, type Side } from "./pairing-world.ts";

/*
 * "The wrong device answers": an attacker sits between two mailboxes, playing the joiner to A and
 * the initiator to J with its own keys. Each side's last value is fixed before the other's is out,
 * so it gets one try per pairing: trying many ciphertexts before J's nonce is known does not help
 * (docs/design.md, "Why this order").
 */

/** Ciphertexts the grinding attacker tries: enough to show the method, few enough to stay fast. */
const TRIES = 200;

async function take<S extends PairingSlot>(box: PairingMailbox, id: string, slot: S) {
  for (;;) {
    const message = await box.getSlot(id, slot);
    if (message !== null && typeof message !== "string") return message;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

interface Wires {
  readonly toA: PairingMailbox;
  readonly idA: string;
  readonly toJ: PairingMailbox;
  readonly idJ: string;
}

/** The attacker as joiner to A, up to A's ciphertext: all that is left is to send its nonce. */
async function joinTowardsA({ replica }: Side, toA: PairingMailbox, idA: string) {
  const { pairing } = replica.crypto;
  const own = pairing.newEphemeral();
  const nonce = pairing.newNonce();
  const commitment = pairing.commitment(own.kemPublicKey, nonce);
  await toA.putSlot(idA, "j-commit", { v: 1, commitment });
  const { nonce: nonceA } = await take(toA, idA, "a-reveal");
  await toA.putSlot(idA, "j-reveal", { v: 1, kemPublicKey: own.kemPublicKey });
  const { cipherText } = await take(toA, idA, "a-encap");
  const transcript = { v: 1, mailboxId: idA, commitment, nonceA, kemPublicKey: own.kemPublicKey, nonceJ: nonce, cipherText } as const;
  return { nonce, sas: pairing.sas(pairing.transcriptHash(transcript)) };
}

/** The attacker as initiator to J, up to J's key: all that is left is to choose the ciphertext. */
async function answerTowardsJ({ replica }: Side, toJ: PairingMailbox, idJ: string) {
  const { pairing } = replica.crypto;
  const { commitment } = await take(toJ, idJ, "j-commit");
  const nonceA = pairing.newNonce();
  await toJ.putSlot(idJ, "a-reveal", { v: 1, nonce: nonceA });
  const { kemPublicKey } = await take(toJ, idJ, "j-reveal");
  /** The digits J would show for this ciphertext and nonce. */
  const sasFor = (cipherText: string, nonceJ: string) =>
    pairing.sas(pairing.transcriptHash({ v: 1, mailboxId: idJ, commitment, nonceA, kemPublicKey, nonceJ, cipherText }));
  return { kemPublicKey, sasFor };
}

async function manInTheMiddle(mallory: Side, { toA, idA, toJ, idJ }: Wires) {
  const { pairing } = mallory.replica.crypto;
  const towardsA = await joinTowardsA(mallory, toA, idA);
  const towardsJ = await answerTowardsJ(mallory, toJ, idJ);
  await toJ.putSlot(idJ, "a-encap", { v: 1, cipherText: pairing.encapsulate(towardsJ.kemPublicKey).cipherText });
  await toA.putSlot(idA, "j-nonce", { v: 1, nonce: towardsA.nonce });
}

const matching = (one: string, other: string) => [...one].filter((digit, i) => digit === other[i]).length;

/**
 * Knows the digits A will show and tries to make J show them. J's nonce is not out yet, so it can
 * only guess one and send the ciphertext whose digits fit that guess best.
 */
async function grindingMiddle(mallory: Side, { toA, idA, toJ, idJ }: Wires) {
  const { pairing } = mallory.replica.crypto;
  const towardsA = await joinTowardsA(mallory, toA, idA);
  const towardsJ = await answerTowardsJ(mallory, toJ, idJ);
  const guess = pairing.newNonce();
  let best = { cipherText: "", fit: -1 };
  for (let i = 0; i < TRIES; i += 1) {
    const { cipherText } = pairing.encapsulate(towardsJ.kemPublicKey);
    const fit = matching(towardsJ.sasFor(cipherText, guess), towardsA.sas);
    if (fit > best.fit) best = { cipherText, fit };
  }
  const nonceWhenChoosing = await toJ.getSlot(idJ, "j-nonce");
  await toJ.putSlot(idJ, "a-encap", { v: 1, cipherText: best.cipherText });
  const { nonce: nonceJ } = await take(toJ, idJ, "j-nonce");
  await toA.putSlot(idA, "j-nonce", { v: 1, nonce: towardsA.nonce });
  return { nonceWhenChoosing, sasA: towardsA.sas, sasJ: towardsJ.sasFor(best.cipherText, nonceJ) };
}

describe("pairing with the wrong device answering", () => {
  const world = usePairingWorld();

  /** Both real commands, each answering into a mailbox the attacker controls, then the attack. */
  async function attacked<T>(attack: (mallory: Side, wires: Wires) => Promise<T>) {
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
    const seen = await attack(mallory, { toA, idA, toJ, idJ });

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
    return { seen, sasA: screenA.sas, sasJ: screenJ.sas };
  }

  it("shows two different codes, and both sides abort with nothing shared", async () => {
    await attacked(manInTheMiddle);
  });

  it("gets no further by trying many ciphertexts, without the joiner's nonce", async () => {
    const { seen, sasA, sasJ } = await attacked(grindingMiddle);
    expect(seen.nonceWhenChoosing).toBeNull();
    // The attacker's own sums are right: it lacked only the nonce.
    expect([seen.sasA, seen.sasJ]).toEqual([sasA[0], sasJ[0]]);
  });

  it("stops before any digits when the nonce is not the one that was committed to", async () => {
    const a = await world.host();
    const mallory = await world.side();
    const toA = a.deps().mailbox;
    const before = (await a.replica.store.ops.since({}, 100)).ops.map((op) => op.opId);
    const shown = screen();
    const initiator = pairInitiator(a.deps(), shown.ui);
    await until(() => shown.codes.length > 0);
    const idA = shown.codes[0] as string;

    await joinTowardsA(mallory, toA, idA);
    await toA.putSlot(idA, "j-nonce", { v: 1, nonce: mallory.replica.crypto.pairing.newNonce() });

    expect(await initiator).toEqual({ status: "aborted", reason: "protocol-error" });
    expect(shown.sas).toEqual([]);
    expect(await toA.getSlot(idA, "a-abort")).toEqual({ v: 1, reason: "protocol-error" });
    expect(await toA.getSlot(idA, "a-grant")).toBeNull();
    expect((await a.replica.store.ops.since({}, 100)).ops.map((op) => op.opId)).toEqual(before);
  });
});
