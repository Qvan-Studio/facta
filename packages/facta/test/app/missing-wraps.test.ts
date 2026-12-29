import { describe, expect, it } from "vitest";
import { missingWraps } from "../../src/app/trust-ops.ts";
import { useWorld } from "./sync/world.ts";

/* Which epochs the repair wraps, while a device's removal is known from its header only. */

describe("an epoch that only a device on its way out announced", () => {
  const world = useWorld();

  it("is wrapped once, to everyone who stays, not as a missing wrap too", async () => {
    const { a, b } = await world.pair();
    const c = await world.replica();
    await a.commitDeviceAdd(c); // added, and no repair has run since: C has no wrap yet
    const epochId = b.crypto.currentEpochId() as string;
    const deps = { crypto: b.crypto, log: () => undefined };

    const made = missingWraps(deps, await a.store.ops.groupOps(), b.deviceId, new Set([a.deviceId]));

    const recovery = b.crypto.group()!.recovery.signPublicKey;
    expect(made.others).toEqual([]);
    expect(made.orphaned.map((wrap) => wrap.epochId)).toEqual([epochId]);
    const recipients = made.orphaned[0]!.wrappedKeys.map((wrap) => wrap.recipient);
    expect(recipients.sort()).toEqual([b.deviceId, c.deviceId, recovery].sort());
  });
});
