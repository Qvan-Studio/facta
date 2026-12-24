import { b64uDecode, b64uEncode, headerSigningInput, type OpHeader, type SnapshotBlob, type UnsignedOpHeader } from "@qvan-studio/facta-protocol";
import { ed25519 } from "@noble/curves/ed25519.js";
import { manifestSigningBytes } from "@qvan-studio/facta-protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { hlcAt, resetOpBuilders } from "../../support/ops.ts";
import { START, type Replica } from "../sync/replica.ts";
import { useWorld, write } from "../sync/world.ts";
import { makeKey, type Key } from "../../contract/transport-world.ts";
import { digest, joined, latestBlob, produce, resign, serving, sortHeaders, statusOf, syncOver, type Parts } from "./support.ts";

const flip = (text: string): string => {
  const bytes = b64uDecode(text)!;
  return b64uEncode(bytes.map((byte, i) => (i === bytes.length - 1 ? byte ^ 1 : byte)));
};

/** Adds a header with its structure, keeping both lists in order-key order. */
function include(by: Replica, parts: Parts, header: OpHeader, structure: Uint8Array): void {
  const byId = new Map(parts.headers.map((h, i) => [h.opId, parts.structures[i]!]));
  byId.set(header.opId, b64uEncode(structure));
  parts.headers = sortHeaders([...parts.headers, header]);
  parts.structures = parts.headers.map((h) => byId.get(h.opId)!);
}

const strangerId = (): string => b64uEncode(ed25519.getPublicKey(stranger));

/** A well-formed header over made-up bytes, far after everything else in the group. */
function unsignedHeader(a: Replica, deviceId: string, structure: Uint8Array): UnsignedOpHeader {
  const hlc = hlcAt(START + 60_000);
  const hashes = { structureHash: a.crypto.hash(structure), contentHash: "A".repeat(43) };
  return { v: 1, opId: "0194f7c2-0000-7000-8000-00000000000a", hlc, deviceId, syncGroupId: a.syncGroupId(), ...hashes };
}

type Forge = (blob: SnapshotBlob, a: Replica) => SnapshotBlob;

const stranger = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const signedByStranger = (blob: SnapshotBlob, producerDeviceId: string): SnapshotBlob => {
  const manifest = { ...blob.manifest, producerDeviceId };
  return { ...blob, manifest, signature: b64uEncode(ed25519.sign(manifestSigningBytes(manifest), stranger)) };
};
/** The first header that is an ordinary memory op. */
const at = (blob: SnapshotBlob) => blob.headers.findIndex((h) => h.trustType === undefined);

const CASES: readonly [string, string, Forge][] = [
  ["a header field changed", "merkle-root", (blob) => ({
    ...blob,
    headers: blob.headers.map((h, i) => (i === at(blob) ? { ...h, contentHash: flip(h.contentHash) } : h)),
  })],
  ["a header changed and the root signed again", "header-signature", (blob, a) =>
    resign(a, blob, (p) => {
      const i = at(blob);
      p.headers[i] = { ...p.headers[i]!, contentHash: flip(p.headers[i]!.contentHash) };
      p.heads = [];
    })],
  ["a header removed", "header-count", (blob) => ({
    ...blob,
    headers: blob.headers.slice(0, -1),
    structures: blob.structures.slice(0, -1),
  })],
  ["a header from a key nobody added", "header-signature", (blob, a) =>
    resign(a, blob, (p) => {
      const structure = Uint8Array.of(1);
      const unsigned = unsignedHeader(a, strangerId(), structure);
      const signature = b64uEncode(ed25519.sign(headerSigningInput(unsigned), stranger));
      include(a, p, { ...unsigned, signature }, structure);
    })],
  ["a trust header written under another device's id", "header-signature", (blob, a) =>
    resign(a, blob, (p) => {
      const structure = Uint8Array.of(1);
      const trust = { trustType: "key-epoch" as const, signerKey: a.deviceId };
      include(a, p, a.crypto.signHeader({ ...unsignedHeader(a, strangerId(), structure), ...trust }), structure);
    })],
  ["a structure byte flipped", "structure-hash", (blob) => ({
    ...blob,
    structures: blob.structures.map((s, i) => (i === at(blob) ? flip(s) : s)),
  })],
  ["a producer nobody added", "producer-untrusted", (blob) =>
    signedByStranger(blob, b64uEncode(ed25519.getPublicKey(stranger)))],
  ["a manifest another key signed", "manifest-signature", (blob) => signedByStranger(blob, blob.manifest.producerDeviceId)],
  ["the heads section flipped", "heads-hash", (blob) => ({ ...blob, heads: flip(blob.heads) })],
  ["a heads section that does not open", "heads-section", (blob, a) => {
    const heads = flip(blob.heads);
    const bytes = b64uDecode(heads)!;
    const manifest = { ...blob.manifest, heads: { sha256: a.crypto.hash(bytes), size: bytes.length } };
    return { ...blob, heads, manifest, signature: a.crypto.sign(manifestSigningBytes(manifest)) };
  }],
  ["a head reference with a forged hash", "head-reference", (blob, a) =>
    resign(a, blob, (p) => {
      p.heads[0] = { ...p.heads[0]!, contentHash: flip(p.heads[0]!.contentHash) };
    })],
  ["a head reference to a header left out", "head-reference", (blob, a) =>
    resign(a, blob, (p) => {
      p.heads.push({ opId: "0194f7c2-0000-7000-8000-00000000000a", contentHash: "A".repeat(43) });
    })],
  ["headers out of order", "order", (blob, a) =>
    resign(a, blob, (p) => {
      p.headers.reverse();
      p.structures.reverse();
    })],
  ["a header twice", "order", (blob, a) =>
    resign(a, blob, (p) => {
      p.headers.push(p.headers.at(-1)!);
      p.structures.push(p.structures.at(-1)!);
    })],
  ["another group's id", "wrong-group", (blob, a) => resign(a, blob, () => undefined, { syncGroupId: "BwcHBwcHBwcHBwcHBwcHBw" })],
  ["a frontier that is not the headers'", "frontier", (blob, a) => resign(a, blob, () => undefined, { frontier: {} })],
  ["a shape that is not a snapshot", "schema", (blob) => ({ ...blob, extra: 1 }) as SnapshotBlob],
];

describe("a tampered snapshot is rejected whole", () => {
  const world = useWorld();
  beforeEach(resetOpBuilders);

  async function setup() {
    const { a } = await world.pair();
    await write(a, "Use pnpm here");
    await write(a, "Tabs, not spaces");
    await a.sync.syncOnce();
    const c = await joined(a, () => world.replica());
    await produce(a);
    return { a, c, blob: await latestBlob(a) };
  }

  it.each(CASES)("%s: %s, and the tail alone still converges", async (_name, why, forge) => {
    const { a, c, blob } = await setup();
    const spy = serving(c.transport, [forge(blob, a)]);
    await syncOver(c, spy.transport).syncOnce();

    expect((await statusOf(c)).snapshot).toMatchObject({ lastRejection: why, lastBootstrapAt: null });
    expect(c.logs).toContainEqual({ event: "snapshot-rejected", why });
    // Nothing came from the snapshot: the tail fetched every structure itself.
    expect(spy.bodies.filter((key) => key.endsWith(":structure"))).toHaveLength(blob.headers.length);
    expect(await digest(c)).toBe(await digest(a));
  });

  it("accepts the untouched blob, served the same way", async () => {
    const { a, c, blob } = await setup();
    const spy = serving(c.transport, [resign(a, blob, () => undefined)]);
    await syncOver(c, spy.transport).syncOnce();
    expect((await statusOf(c)).snapshot.lastRejection).toBeNull();
    expect(spy.bodies.filter((key) => key.endsWith(":structure"))).toEqual([]);
  });

  it("rejects a producer this replica has already seen removed", async () => {
    const { a, c, blob } = await setup();
    await c.sync.syncOnce();
    const structure = { type: "device-remove/v1" as const, key: a.deviceId };
    const device = { deviceId: c.deviceId, syncGroupId: c.syncGroupId() };
    await commitOps(c.store, [buildOp({ clock: c.clock, device }, structure, null)]);
    await syncOver(c, serving(c.transport, [blob]).transport).syncOnce({ resync: true });
    expect((await statusOf(c)).snapshot.lastRejection).toBe("producer-untrusted");
  });
});

describe("a snapshot taken after a rotation of the recovery key", () => {
  const world = useWorld();

  it("verifies with the RecoveryRotate and the removal of the genesis key it carries", async () => {
    const { a } = await world.pair();
    const next = makeKey();
    const genesis = a.crypto.group()!.recovery.signPublicKey;
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    a.clock.setWallMs(START + 1_000);
    const rotate = {
      type: "recovery-rotate/v1" as const,
      signPublicKey: next.publicKey,
      kemPublicKey: a.crypto.device().kemPublicKey,
    };
    await commitOps(a.store, [buildOp({ clock: a.clock, device }, rotate, null)]);
    await a.sync.push();
    await removeSignedBy(a, next, genesis);
    await a.sync.syncOnce();
    await write(a, "Written after the rotation");
    await a.sync.syncOnce();
    const c = await joined(a, () => world.replica());
    // The rotation made A re-key. As pairing does, and `joined` does not, hand over every epoch.
    for (const epochId of a.crypto.epochIds()) {
      await c.crypto.unwrapKey(epochId, a.crypto.wrapKey(epochId, c.crypto.device().kemPublicKey));
    }
    await produce(a);
    const spy = serving(c.transport, [await latestBlob(a)]);

    await syncOver(c, spy.transport).syncOnce();

    expect((await statusOf(c)).snapshot.lastRejection).toBeNull();
    expect(spy.bodies.filter((key) => key.endsWith(":structure"))).toEqual([]);
  });

  /** A removes `key` under its own id, signed by `signer`, onto the relay; A pulls it back. */
  async function removeSignedBy(a: Replica, signer: Key, key: string): Promise<void> {
    const opId = "0194f7c2-0000-7000-8000-00000000000b";
    const structure = { type: "device-remove/v1" as const, key };
    const seal = (part: "structure" | "content", value: unknown): Uint8Array =>
      a.crypto.seal({ opId, part, plaintext: new TextEncoder().encode(JSON.stringify(value)) });
    const parts = { structure: seal("structure", structure), content: seal("content", null) };
    const unsigned: UnsignedOpHeader = {
      v: 1,
      opId,
      hlc: hlcAt(START + 2_000),
      deviceId: a.deviceId,
      syncGroupId: a.syncGroupId(),
      structureHash: a.crypto.hash(parts.structure),
      contentHash: a.crypto.hash(parts.content),
      trustType: "device-remove",
      subjectKey: key,
      signerKey: signer.publicKey,
    };
    await a.transport.pushHeaders([{ ...unsigned, signature: signer.sign(headerSigningInput(unsigned)) }]);
    await a.transport.putBody(opId, "structure", parts.structure);
    await a.transport.putBody(opId, "content", parts.content);
    a.clock.setWallMs(START + 3_000);
    await a.sync.pull();
    expect(await a.store.ops.header(opId)).not.toBeNull();
  }
});
