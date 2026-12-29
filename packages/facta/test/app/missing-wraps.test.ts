import { describe, expect, it } from "vitest";
import { applyOpsInTx } from "../../src/app/apply-ops.ts";
import { sealWith } from "../../src/app/sealed-trust-op.ts";
import { heldChanges } from "../../src/app/sync/trust.ts";
import { buildTrustOp, missingWraps } from "../../src/app/trust-ops.ts";
import type { Structure } from "../../src/core/op/types.ts";
import { START, type Replica } from "./sync/replica.ts";
import { useWorld } from "./sync/world.ts";

/* Which epochs the repair wraps, while a device's removal is known from its header only. */

describe("an epoch that a held removal takes away", () => {
  const world = useWorld();

  const build = (on: Replica, structure: Structure) =>
    buildTrustOp({ store: on.store, clock: on.clock, deviceId: on.deviceId, syncGroupId: on.syncGroupId() }, structure);

  /** B removes A at START + 1 s; A, not knowing, announces an epoch after that. */
  async function lateEpoch() {
    const { a, b } = await world.pair();
    const c = await world.replica();
    await a.commitDeviceAdd(c); // added, and no repair has run since: C has no wrap yet
    const first = a.crypto.currentEpochId() as string;
    b.clock.setWallMs(START + 1_000);
    const removal = await build(b, { type: "device-remove/v1", key: a.deviceId });
    const { header } = sealWith(b.crypto, b.syncGroupId(), removal, (unsigned) => b.crypto.signHeader(unsigned));

    a.clock.setWallMs(START + 2_000);
    const late = await a.crypto.createEpoch();
    const wrappedKeys = [{ recipient: a.deviceId, wrapped: a.crypto.wrapKey(late, a.crypto.device().kemPublicKey) }];
    const announced = await build(a, { type: "key-epoch/v1", epochId: late, wrappedKeys });
    await a.store.transact((tx) => applyOpsInTx(tx, [announced]));
    await b.crypto.unwrapKey(late, a.crypto.wrapKey(late, b.crypto.device().kemPublicKey));
    return { b, c, first, late, header, ops: await a.store.ops.groupOps() };
  }

  it("is wrapped once, to everyone who stays, not as a missing wrap too", async () => {
    const { b, c, first, late, header, ops } = await lateEpoch();
    const recovery = b.crypto.group()!.recovery.signPublicKey;
    const held = heldChanges([header], ops, recovery);

    const made = missingWraps({ crypto: b.crypto, log: () => undefined }, ops, b.deviceId, held);

    expect(made.orphaned.map((wrap) => wrap.epochId)).toEqual([late]);
    const recipients = made.orphaned[0]!.wrappedKeys.map((wrap) => wrap.recipient);
    expect(recipients.sort()).toEqual([b.deviceId, c.deviceId, recovery].sort());
    // The first epoch was announced before the removal: it only lacks C's wrap.
    expect(made.others.map((wrap) => wrap.epochId)).toEqual([first]);
  });
});
