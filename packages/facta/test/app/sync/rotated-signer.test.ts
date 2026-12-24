import { headerSigningInput, type OpHeader, type UnsignedOpHeader } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { trustFieldsFor } from "../../../src/core/op/header.ts";
import type { Structure } from "../../../src/core/op/types.ts";
import type { Transport } from "../../../src/core/ports/index.ts";
import { makeKey, type Key } from "../../contract/transport-world.ts";
import { hlcAt } from "../../support/ops.ts";
import { START, type Replica } from "./replica.ts";
import { bytesOf, held, rejected, useWorld } from "./world.ts";

/*
 * Who may sign under another device's id: a recovery key that was rotated in may remove under it,
 * and do nothing else (docs/design.md, "Devices and keys").
 */

/** The relay takes an author's headers in rising order, so what arrives early is also dated early. */
const BEFORE_ROTATION = START + 500;
const opId = (n: number): string => `0194f7c2-0000-7000-8000-${String(n).padStart(12, "0")}`;

describe("a rotated-in recovery key under a device's id", () => {
  const world = useWorld();

  /** B has `a` and `b` in the group and knows nothing of the rotation yet. */
  async function setup() {
    const { a, b } = await world.pair();
    const next = makeKey();
    return { a, b, next };
  }

  async function rotate(a: Replica, next: Key): Promise<void> {
    a.clock.setWallMs(START + 1_000);
    const structure = {
      type: "recovery-rotate/v1" as const,
      signPublicKey: next.publicKey,
      kemPublicKey: a.crypto.device().kemPublicKey,
    };
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    await commitOps(a.store, [buildOp({ clock: a.clock, device }, structure, null)]);
    await a.sync.push();
  }

  /** A header and bodies under `author`'s id, signed by `key`, straight onto the relay. */
  async function signedBy(a: Replica, key: Key, structure: Structure, n: number, atMs = START + 2_000): Promise<OpHeader> {
    const id = opId(n);
    const clear = structure.type === "key-epoch/v1";
    const seal = (part: "structure" | "content", value: unknown): Uint8Array => {
      const input = { opId: id, part, plaintext: bytesOf(value) };
      return clear ? a.crypto.sealClear(input) : a.crypto.seal(input);
    };
    const parts = { structure: seal("structure", structure), content: seal("content", null) };
    const unsigned: UnsignedOpHeader = {
      v: 1,
      opId: id,
      hlc: hlcAt(atMs + n),
      deviceId: a.deviceId,
      syncGroupId: a.syncGroupId(),
      structureHash: a.crypto.hash(parts.structure),
      contentHash: a.crypto.hash(parts.content),
      ...trustFieldsFor(structure),
      signerKey: key.publicKey,
    };
    const header = { ...unsigned, signature: key.sign(headerSigningInput(unsigned)) };
    await a.transport.pushHeaders([header]);
    await a.transport.putBody(id, "structure", parts.structure);
    await a.transport.putBody(id, "content", parts.content);
    return header;
  }

  const forged = (a: Replica, b: Replica): readonly (readonly [string, Structure])[] => [
    ["a key-epoch", { type: "key-epoch/v1", epochId: opId(900), wrappedKeys: [{ recipient: b.deviceId, wrapped: "AAAA" }] }],
    ["a device-add for a third key", { type: "device-add/v1", key: makeKey().publicKey, kemPublicKey: a.crypto.device().kemPublicKey, name: "x" }],
  ];

  const applied = async (on: Replica, id: string): Promise<boolean> => (await on.store.ops.header(id)) !== null;

  it("may remove a device under another device's id", async () => {
    const { a, b, next } = await setup();
    await rotate(a, next);
    const header = await signedBy(a, next, { type: "device-remove/v1", key: b.deviceId }, 1);

    await b.sync.pull();

    expect(await applied(b, header.opId)).toBe(true);
    expect(await rejected(b)).toEqual([]);
  });

  it("may not sign a key-epoch or a device-add for a third key", async () => {
    const { a, b, next } = await setup();
    await rotate(a, next);
    const headers: OpHeader[] = [];
    for (const [index, [, structure]] of forged(a, b).entries()) headers.push(await signedBy(a, next, structure, index + 1));

    await b.sync.pull();

    expect((await rejected(b)).sort()).toEqual(headers.map((h) => [h.opId, "trust-fields"]).sort());
  });

  it("may not sign a memory op: a signer without a trust type is not even a header", async () => {
    const { a, b, next } = await setup();
    await rotate(a, next);
    const unsigned: UnsignedOpHeader = {
      v: 1,
      opId: opId(3),
      hlc: hlcAt(START + 3_000),
      deviceId: a.deviceId,
      signerKey: next.publicKey,
      syncGroupId: a.syncGroupId(),
      structureHash: "A".repeat(43),
      contentHash: "A".repeat(43),
    };
    await a.transport.pushHeaders([{ ...unsigned, signature: next.sign(headerSigningInput(unsigned)) }]);

    await b.sync.pull();

    expect(await applied(b, unsigned.opId)).toBe(false);
    expect((await rejected(b)).map(([id]) => id)).toEqual([unsigned.opId]);
  });

  /** The header arrives before the RecoveryRotate that admits its signer. */
  async function early(a: Replica, b: Replica, header: OpHeader): Promise<void> {
    const only: Transport = { ...b.transport, pullHeaders: async () => ({ headers: [header], more: false }) };
    await b.restart(only).pull();
  }

  it("is held while its signer is unknown, then rejected if it may not write as its author", async () => {
    const { a, b, next } = await setup();
    const [, structure] = forged(a, b)[0] as readonly [string, Structure];
    const header = await signedBy(a, next, structure, 1, BEFORE_ROTATION);
    await early(a, b, header);
    expect(await held(b)).toEqual([[header.opId, "unknown-signer"]]);

    await rotate(a, next);
    await b.sync.pull();

    expect(await held(b)).toEqual([]);
    expect(await rejected(b)).toEqual([[header.opId, "trust-fields"]]);
    expect(await applied(b, header.opId)).toBe(false);
  });

  it("is held while its signer is unknown, then applied if it is a removal", async () => {
    const { a, b, next } = await setup();
    const header = await signedBy(a, next, { type: "device-remove/v1", key: b.deviceId }, 1, BEFORE_ROTATION);
    await early(a, b, header);
    expect(await held(b)).toEqual([[header.opId, "unknown-signer"]]);

    await rotate(a, next);
    await b.sync.pull();

    expect(await applied(b, header.opId)).toBe(true);
  });
});
