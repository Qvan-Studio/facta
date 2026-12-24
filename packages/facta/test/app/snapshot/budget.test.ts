import { describe, expect, it } from "vitest";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { CONTENT_PER_CYCLE } from "../../../src/app/snapshot/apply.ts";
import { createSnapshotService } from "../../../src/app/snapshot/index.ts";
import { snapshotDeps } from "../../../src/app/sync/snapshot.ts";
import { CTX, SCOPE } from "../sync/replica.ts";
import { useWorld } from "../sync/world.ts";
import { DAY_MS, joined, latestBlob, produce, rememberMany, spyOn, statusOf, syncOver } from "./support.ts";

describe("the content fetches of a bootstrap", () => {
  const world = useWorld();

  /** More heads than one cycle fetches, backfill included; the last one, past the budget, has expired. */
  async function bigGroup() {
    const { a } = await world.pair();
    await rememberMany(a, CONTENT_PER_CYCLE + 120);
    a.clock.advance(1); // the last id too, which is the order backfill takes them in
    const last = (await a.memory.remember(CTX, { text: "Old made-up note", scope: SCOPE, source: "agent" })).id;
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const expire = { type: "expire/v1" as const, chain: last, cutoff: a.clock.wallMs() + DAY_MS };
    await commitOps(a.store, [buildOp({ clock: a.clock, device }, expire, null)]);
    await a.sync.syncOnce();
    await produce(a);
    return { a, last };
  }

  it("are limited, with every op stored at once", async () => {
    const { a } = await bigGroup();
    const c = await joined(a, () => world.replica());
    const spy = spyOn(c.transport);

    await createSnapshotService(snapshotDeps(c.deps(spy.transport))).maybeBootstrap();

    expect(spy.bodies).toHaveLength(CONTENT_PER_CYCLE);
    expect((await statusOf(c)).snapshot.lastBootstrapAt).not.toBeNull();
    expect((await c.store.sync.snapshotStats()).count).toBe((await latestBlob(c)).headers.length);
    // The live heads past the share have no content yet, so no head listing counts them.
    expect(await c.store.memories.unfetchedHeads()).toHaveLength(120);
  });

  it("are made up on later cycles, an expired head included", async () => {
    const { a, last } = await bigGroup();
    const c = await joined(a, () => world.replica());
    const spy = spyOn(c.transport);
    const sync = syncOver(c, spy.transport);

    await sync.syncOnce();
    expect((await c.store.memories.get(last))?.content).toBeNull();
    await sync.syncOnce();

    expect((await c.store.memories.get(last))?.content?.text).toBe("Old made-up note");
    expect(await c.store.memories.unfetchedHeads()).toEqual([]);
    // Only C's own device-add, written after the snapshot, comes with the tail.
    expect(spy.bodies.filter((key) => key.endsWith(":structure"))).toHaveLength(1);
    expect(new Set(spy.bodies).size).toBe(spy.bodies.length);
  });

  it("stay owed for an op that has no envelope here yet, as a held one has none", async () => {
    const { a } = await world.pair();
    await a.store.transact((tx) => tx.sync.setValue("snapshot.deferredContent", JSON.stringify(["made-up-id"])));
    await a.sync.syncOnce();
    expect(await a.store.sync.getValue("snapshot.deferredContent")).toBe(JSON.stringify(["made-up-id"]));
  });
});
