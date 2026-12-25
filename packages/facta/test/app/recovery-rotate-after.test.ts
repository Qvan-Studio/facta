import { describe, expect, it } from "vitest";
import { rotateRecovery } from "../../src/app/recovery-rotate.ts";
import type { MemoryRelay } from "../../src/adapters/transport-memory/index.ts";
import { partsOf } from "./command-parts.ts";
import { runPairing, usePairingWorld } from "./pairing-world.ts";
import { digest, joined, produce, statusOf } from "./snapshot/support.ts";
import type { Replica } from "./sync/replica.ts";
import { useWorld, write } from "./sync/world.ts";

/* What the group can still do once its recovery keys are new. */

async function rotateOn(on: Replica, relay: MemoryRelay): Promise<void> {
  const session = on.crypto.recovery.open(on.crypto.recovery.generatePhrase());
  try {
    expect((await rotateRecovery(partsOf(on, relay), session)).notSent).toBeNull();
  } finally {
    session.dispose();
  }
}

describe("after a rotation, pairing", () => {
  const world = usePairingWorld();

  it("adds a third device, which passes its check", async () => {
    const a = await world.host();
    a.replica.clock.advance(1_000);
    await rotateOn(a.replica, world.relay());
    a.replica.clock.advance(1_000);
    const c = await world.side();
    c.replica.clock.setWallMs(a.replica.clock.wallMs());

    const done = await runPairing(a, c);

    expect([done.a.status, done.j.status]).toEqual(["paired", "paired"]);
  });
});

describe("after a rotation, a snapshot", () => {
  const world = useWorld();

  it("is taken by a new device", async () => {
    const { a, b } = await world.pair();
    await write(a, "kept in a snapshot");
    await a.sync.syncOnce();
    await rotateOn(a, world.relay());
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    await produce(b);
    const c = await joined(a, () => world.replica());
    // A pairing grant hands over the older keys as well; `enroll` only the current one.
    const { kemPublicKey } = c.crypto.device();
    for (const id of a.crypto.epochIds()) await c.crypto.unwrapKey(id, a.crypto.wrapKey(id, kemPublicKey));

    await c.sync.syncOnce();

    expect(await digest(c)).toBe(await digest(a));
    const { snapshot } = await statusOf(c);
    expect([snapshot.lastRejection, snapshot.lastBootstrapAt !== null]).toEqual([null, true]);
  });
});
