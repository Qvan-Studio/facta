import { describe, expect, it } from "vitest";
import { createRetentionService } from "../../../src/app/retention.ts";
import { CONTENT_PER_CYCLE } from "../../../src/app/snapshot/apply.ts";
import { createSnapshotService } from "../../../src/app/snapshot/index.ts";
import { snapshotDeps } from "../../../src/app/sync/snapshot.ts";
import { DAY_MS } from "../../../src/core/keeper.ts";
import { CTX, SCOPE, type Replica } from "../sync/replica.ts";
import { useWorld, write } from "../sync/world.ts";
import { joined, latestBlob, openHeads, produce, rememberMany, spyOn, syncOver } from "./support.ts";

/* Where snapshots (#35) meet retention over sync (#34). */

const bootstrap = (on: Replica) => createSnapshotService(snapshotDeps(on.deps())).maybeBootstrap();
const sweep = (on: Replica) =>
  createRetentionService({ store: on.store, transport: null, clock: on.clock, log: () => undefined }).sweepExpired();
const contentKeys = (bodies: readonly string[], id: string) => bodies.filter((key) => key === `${id}:content`);

describe("a bootstrap and retention", () => {
  const world = useWorld();

  /** A group with one superseded version, whose content a snapshot does not bring. */
  async function revised() {
    const { a } = await world.pair();
    const first = await write(a, "Use pnpm 8");
    const second = (await a.memory.update(CTX, { id: first, text: "Use pnpm 9", source: "manual" })).id;
    await a.sync.syncOnce();
    await produce(a);
    const c = await joined(a, () => world.replica());
    return { a, c, first, second };
  }

  /** More heads than a cycle fetches; `last` is the one the budget leaves for the backfill. */
  async function deferred() {
    const { a } = await world.pair();
    await rememberMany(a, CONTENT_PER_CYCLE + 120);
    a.clock.advance(1);
    const last = (await a.memory.remember(CTX, { text: "Old made-up note", scope: SCOPE, source: "agent" })).id;
    await a.sync.syncOnce();
    await produce(a);
    const c = await joined(a, () => world.replica());
    return { a, c, last };
  }

  it("does not take content it never asked for as deleted on the relay", async () => {
    const { c, first } = await revised();
    await syncOver(c, c.transport).syncOnce();
    expect((await c.store.memories.get(first))?.content).toBeNull();
    expect(await c.store.sync.contentGone()).toEqual([]);
  });

  it("records a head the relay says is gone, and does not ask for it again", async () => {
    const { a, c, second } = await revised();
    await a.transport.deleteBodies([second]);
    const spy = spyOn(c.transport);
    const sync = syncOver(c, spy.transport);
    await sync.syncOnce();
    await sync.syncOnce();
    expect((await c.store.sync.contentGone()).map((e) => e.opId)).toEqual([second]);
    expect(contentKeys(spy.bodies, second)).toHaveLength(1);
    expect((await c.store.sync.pending()).length).toBe(0);
  });

  it("records content a backfill finds gone, and does not ask for it again", async () => {
    const { a, c, last } = await deferred();
    await a.transport.deleteBodies([last]);
    const spy = spyOn(c.transport);
    const sync = syncOver(c, spy.transport);
    await sync.syncOnce();
    await sync.syncOnce();
    await sync.syncOnce();
    expect((await c.store.sync.contentGone()).map((e) => e.opId)).toEqual([last]);
    expect(contentKeys(spy.bodies, last)).toHaveLength(1);
  });

  it("does not fetch content this device dropped before the backfill got to it", async () => {
    const { c, last } = await deferred();
    const spy = spyOn(c.transport);
    const sync = syncOver(c, spy.transport);
    await sync.syncOnce();
    expect((await c.store.memories.get(last))?.content).toBeNull();
    await c.memory.forget(CTX, { id: last });
    await sync.syncOnce();
    await sync.syncOnce();
    expect(contentKeys(spy.bodies, last)).toEqual([]);
  });

  it("counts as not caught up until the ordinary pull has reached its end", async () => {
    const { c } = await revised();
    await c.store.transact((tx) => {
      tx.sync.setValue("caughtUpGroup", c.syncGroupId());
      tx.sync.setValue("caughtUpAt", String(c.clock.wallMs()));
    });
    await bootstrap(c);
    expect((await c.store.ops.header((await latestBlob(c)).headers.at(-1)!.opId))).not.toBeNull();
    expect(await c.store.sync.getValue("caughtUpGroup")).toBe("");
    await c.sync.pull();
    expect(await c.store.sync.getValue("caughtUpGroup")).toBe(c.syncGroupId());
  });

  it("is followed by a prune whose relay deletes are sent for what the snapshot brought", async () => {
    const { a } = await world.pair();
    const id = (await a.memory.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" })).id;
    await a.sync.syncOnce();
    await produce(a);
    const c = await joined(a, () => world.replica());
    await syncOver(c, c.transport).syncOnce();
    c.clock.advance(181 * DAY_MS);
    expect((await c.memory.prune(CTX)).expired).toEqual([id]);
    await c.sync.syncOnce();
    c.clock.advance(91 * DAY_MS);
    await sweep(c);
    await c.sync.syncOnce();
    expect((await c.transport.getBody(id, "content")).kind).toBe("gone");
    expect(await c.store.sync.relayDeletesQueued()).toBe(0);
  });

  it("is not offered a head whose content the producer dropped", async () => {
    const { a } = await world.pair();
    const id = (await a.memory.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" })).id;
    await a.sync.syncOnce();
    a.clock.advance(181 * DAY_MS);
    await a.memory.prune(CTX);
    a.clock.advance(91 * DAY_MS);
    await sweep(a);
    await a.memory.pin(CTX, { id, value: true }); // live again, without its content
    await a.sync.syncOnce();
    await produce(a);
    expect(openHeads(a, await latestBlob(a)).map((ref) => ref.opId)).not.toContain(id);
  });
});
