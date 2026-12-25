import { describe, expect, it } from "vitest";
import { write } from "../sync/world.ts";
import { useWorld } from "../sync/world.ts";
import { digest, frontier, joined, produce, spyOn, syncOver } from "./support.ts";

describe("two snapshots made at once", () => {
  const world = useWorld();

  it("converge whichever one a new device picks", async () => {
    const { a, b } = await world.pair();
    await write(a, "Use pnpm here");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    await write(b, "Tabs, not spaces");
    await write(b, "Ship on Mondays");
    await b.sync.push(); // A has not pulled these, so its snapshot is the smaller one

    const [c, d] = [await joined(a, () => world.replica()), await joined(a, () => world.replica())];
    await b.sync.pull();
    const small = await produce(a);
    const large = await produce(b);
    expect(large.headerCount).toBeGreaterThan(small.headerCount);

    const taken: string[] = [];
    const inner = c.transport;
    const forC = spyOn(inner, { getSnapshot: (id) => (taken.push(id), inner.getSnapshot(id)) });
    await syncOver(c, forC.transport).syncOnce();
    expect(taken).toEqual([large.snapshotId]);

    const other = d.transport;
    const onlyA = spyOn(other, {
      latestSnapshots: async () => (await other.latestSnapshots()).filter((s) => s.id === small.snapshotId),
    });
    await syncOver(d, onlyA.transport).syncOnce();

    // Twice: the first round also writes the wraps of the epoch for the new devices.
    for (const replica of [a, b, c, d, a, b, c, d]) await replica.sync.syncOnce();
    for (const replica of [b, c, d]) {
      expect(await digest(replica)).toBe(await digest(a));
      expect(await frontier(replica)).toEqual(await frontier(a));
    }
  });

  it("falls to the other one when the better fails verification", async () => {
    const { a, b } = await world.pair();
    await write(a);
    await a.sync.syncOnce();
    const good = await produce(a);
    await write(b, "Another made-up note");
    await b.sync.syncOnce();
    const bad = await produce(b);
    const c = await joined(a, () => world.replica());
    const inner = c.transport;
    const spy = spyOn(inner, {
      getSnapshot: async (id) => {
        const bytes = await inner.getSnapshot(id);
        return id === bad.snapshotId ? bytes.slice(1) : bytes;
      },
    });
    await syncOver(c, spy.transport).syncOnce();

    expect(JSON.parse((await c.store.sync.getValue("snapshot.handled"))!)).toEqual({
      [bad.snapshotId]: "schema",
      [good.snapshotId]: "applied",
    });
    expect(c.logs).toContainEqual({ event: "snapshot-rejected", why: "schema" });
    expect((await c.store.sync.getValue("snapshot.lastRejection")) ?? "").toBe("");
    expect(await digest(c)).toBe(await digest(b));
  });
});
