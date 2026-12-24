import { beforeEach, describe, expect, it } from "vitest";
import { proveGroup } from "../../src/app/recovery-lookup.ts";
import type { OpHeader } from "../../src/core/op/header.ts";
import type { Crypto, Transport } from "../../src/core/ports/index.ts";
import { makeKey, makeWorld, type World } from "../contract/transport-world.ts";
import { useWorld } from "./sync/world.ts";

/* What a relay says about a group is a claim. Only what signatures and the phrase bear out is used. */

const REFUSED = "The relay's data for this group does not check out against this recovery phrase. Nothing was changed.";

describe("proveGroup", () => {
  const replicas = useWorld();
  let made: World;
  let crypto: Crypto;
  beforeEach(async () => {
    made = makeWorld();
    crypto = (await replicas.replica()).crypto;
  });

  /** A relay that serves these headers, whatever is asked. */
  const serving = (headers: readonly OpHeader[], more = false): { transport: Transport; asked: () => number } => {
    let asked = 0;
    const transport = { pullHeaders: async () => ((asked += 1), { headers, more }) } as unknown as Transport;
    return { transport, asked: () => asked };
  };

  const prove = (headers: readonly OpHeader[], key = made.recovery.publicKey) =>
    proveGroup(serving(headers).transport, crypto, made.syncGroupId, key);

  it("proves a group by the DeviceAdd the recovery key signed", async () => {
    const proven = await prove(made.request.headers);

    expect(proven.genesisKey).toBe(made.recovery.publicKey);
    expect(proven.trust.trusted).toEqual([made.device.publicKey]);
    expect(proven.headers.map((h) => h.opId)).toEqual(made.request.headers.map((h) => h.opId));
  });

  it("proves a rotated group by the removal of the genesis key that the new key signed", async () => {
    const next = makeKey();
    const rotate = made.sealed(10, { trustType: "recovery-rotate", subject: next.publicKey });
    const proof = made.sealed(11, { signer: next, trustType: "device-remove", subject: made.recovery.publicKey });

    const proven = await prove([...made.request.headers, rotate.header, proof.header], next.publicKey);

    expect([proven.genesisKey, proven.trust.recoveryKey]).toEqual([made.recovery.publicKey, next.publicKey]);
  });

  it("refuses a rotated-out key", async () => {
    const next = makeKey();
    const rotate = made.sealed(10, { trustType: "recovery-rotate", subject: next.publicKey });

    await expect(prove([...made.request.headers, rotate.header])).rejects.toThrow(REFUSED);
  });

  it("refuses a group invented around the public key", async () => {
    const relay = makeKey();
    const options = { author: relay, signer: relay, trustType: "device-add", subject: relay.publicKey } as const;

    await expect(prove([made.sealed(1, options).header])).rejects.toThrow(REFUSED);
  });

  it("refuses headers of another group", async () => {
    const other = makeWorld();
    const headers = other.request.headers;

    await expect(prove(headers, other.recovery.publicKey)).rejects.toThrow(REFUSED);
  });

  it("drops a header whose signature is wrong", async () => {
    const [add, epoch] = made.request.headers as [OpHeader, OpHeader];
    const forged = { ...add, subjectKey: makeKey().publicKey };

    await expect(prove([forged, epoch])).rejects.toThrow(REFUSED);
  });

  it("refuses two candidates for the genesis key", async () => {
    const removals = [10, 11].map(
      (at) => made.sealed(at, { signer: made.recovery, trustType: "device-remove", subject: makeKey().publicKey }).header,
    );

    await expect(prove([...made.request.headers, ...removals])).rejects.toThrow(REFUSED);
  });

  it("stops at a page that moves nothing, however often the relay says there is more", async () => {
    const relay = serving(made.request.headers, true);

    const proven = await proveGroup(relay.transport, crypto, made.syncGroupId, made.recovery.publicKey);

    expect(relay.asked()).toBe(2);
    expect(proven.headers).toHaveLength(2);
  });
});
