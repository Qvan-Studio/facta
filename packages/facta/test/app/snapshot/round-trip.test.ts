import { beforeEach, describe, expect, it } from "vitest";
import { resetOpBuilders } from "../../support/ops.ts";
import { richHistory } from "./history.ts";
import { heads, startGroup } from "../sync/replica.ts";
import { readHeads } from "../../../src/app/sync/status.ts";
import { useWorld, write } from "../sync/world.ts";
import { digest, joined, latestBlob, openHeads, produce, spyOn, statusOf, syncOver } from "./support.ts";

describe("a new replica bootstraps from a snapshot", () => {
  const world = useWorld();
  beforeEach(resetOpBuilders);

  async function setup() {
    const { a, b } = await world.pair();
    const history = await richHistory(a, b);
    const c = await joined(a, () => world.replica());
    await produce(a);
    return { a, c, history, blob: await latestBlob(a) };
  }

  it("ends with the producer's heads, fetching content for heads only and no structure", async () => {
    const { a, c, history, blob } = await setup();
    const spy = spyOn(c.transport);
    await syncOver(c, spy.transport).syncOnce();

    expect(await digest(c)).toBe(await digest(a));
    expect(await heads(c)).toEqual(await heads(a));
    const headIds = openHeads(a, blob).map((ref) => ref.opId);
    expect(spy.bodies.sort()).toEqual(headIds.map((id) => `${id}:content`).sort());
    expect(headIds).toContain(history.kept);
    expect(headIds).not.toContain(history.forgotten);
    expect(headIds).not.toContain(history.trimmed);
    expect((await c.store.memories.get(history.trimmed))?.content).toBeNull();
    expect(await c.store.sync.pending()).toEqual([]);
    expect((await statusOf(c)).snapshot).toMatchObject({ lastSeenId: blob.manifest.snapshotId, lastRejection: null });
    expect((await statusOf(c)).snapshot.lastBootstrapAt).not.toBeNull();
  });

  it("keeps the blob free of anything but ids, hashes and ciphertext", async () => {
    const { a, blob } = await setup();
    const text = JSON.stringify(blob);
    for (const secret of ["pnpm", "Fridays", "acme/widgets", "remember/v1"]) expect(text).not.toContain(secret);
    const sealedHeads = Buffer.from(blob.heads, "base64url").toString("latin1");
    for (const { opId } of openHeads(a, blob)) expect(sealedHeads).not.toContain(opId);
  });

  it("does not take the same snapshot again, nor the one it produced itself", async () => {
    const { a, c } = await setup();
    await syncOver(c, c.transport).syncOnce();
    for (const replica of [a, c]) {
      let downloads = 0;
      const transport = replica.transport;
      const spy = spyOn(transport, { getSnapshot: (id) => ((downloads += 1), transport.getSnapshot(id)) });
      await syncOver(replica, spy.transport).syncOnce();
      expect(downloads).toBe(0);
    }
  });

  it("leaves a lone device's own snapshot alone", async () => {
    const a = await world.replica();
    await startGroup(a);
    await a.sync.registerGroup();
    await write(a);
    await a.sync.syncOnce();
    await produce(a);
    const inner = a.transport;
    let downloads = 0;
    const spy = spyOn(inner, { getSnapshot: (id) => ((downloads += 1), inner.getSnapshot(id)) });
    await syncOver(a, spy.transport).syncOnce();
    expect(downloads).toBe(0);
  });

  it("applies a snapshot on the manual pull too", async () => {
    const { a, c } = await setup();
    const spy = spyOn(c.transport);
    await syncOver(c, spy.transport).pull();
    expect(await digest(c)).toBe(await digest(a));
    expect(spy.bodies.filter((key) => key.endsWith(":structure"))).toEqual([]);
  });

  it("finishes a half-done bootstrap at the next cycle", async () => {
    const { a, c } = await setup();
    const inner = c.transport;
    let fail = true;
    const spy = spyOn(inner, {
      getBody: (opId, part) => {
        if (fail) throw new (class extends Error {})("made up outage");
        return inner.getBody(opId, part);
      },
    });
    await expect(syncOver(c, spy.transport).syncOnce()).rejects.toThrow("made up outage");
    fail = false;
    const second = spyOn(inner);
    await syncOver(c, second.transport).syncOnce();
    expect(await digest(c)).toBe(await digest(a));
    expect(second.bodies.filter((key) => key.endsWith(":structure"))).toEqual([]);
  });

  it("holds a head whose content does not hash to its header, and completes it later", async () => {
    const { a, c, blob } = await setup();
    const [ref] = openHeads(a, blob);
    const inner = c.transport;
    let tamper = true;
    const spy = spyOn(inner, {
      getBody: async (opId, part) => {
        const found = await inner.getBody(opId, part);
        if (!tamper || opId !== ref!.opId || part !== "content" || found.kind !== "ok") return found;
        return { kind: "ok", bytes: found.bytes.map((byte, i) => (i === 0 ? byte ^ 1 : byte)) };
      },
    });
    const sync = syncOver(c, spy.transport);
    await sync.syncOnce();
    expect((await c.store.sync.pending()).map((e) => [e.opId, e.reason.kind])).toContainEqual([ref!.opId, "awaiting-body"]);
    // Held, never refused: the bytes were wrong, not the op.
    expect(await c.store.sync.rejected(10)).toEqual([]);
    tamper = false;
    c.clock.advance(3_600_001);
    await sync.syncOnce();
    expect(await digest(c)).toBe(await digest(a));
  });

  it("applies a head whose content the relay deleted, without content", async () => {
    const { a, c, blob } = await setup();
    const [ref] = openHeads(a, blob);
    await a.transport.deleteBodies([ref!.opId]);
    await syncOver(c, c.transport).syncOnce();
    expect((await c.store.memories.get(ref!.opId))?.content).toBeNull();
    // A still holds the content, and a head without it is not counted on C.
    const [onA, onC] = [await readHeads(a), await readHeads(c)];
    expect(onC.count).toBe(onA.count - 1);
    expect((await c.store.sync.contentGone()).map((entry) => entry.opId)).toEqual([ref!.opId]);
  });
});
