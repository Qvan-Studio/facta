import { describe, expect, it } from "vitest";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import { CTX, heads, SCOPE, type Replica } from "../sync/replica.ts";
import { useWorld, write } from "../sync/world.ts";
import { joined, produce, spyOn, syncOver } from "./support.ts";

const HOUR_MS = 3_600_000;
const textOf = async (on: Replica, id: string) => (await on.store.memories.get(id))?.content?.text ?? null;

describe("content a bootstrap never fetched", () => {
  const world = useWorld();

  /** A merged M1 into M2 and made a snapshot; B, which had not seen that, forgot M2. */
  async function unmerged() {
    const { a, b } = await world.pair();
    const first = await write(a, "Deploy on Fridays");
    const second = await write(a, "Deploy on Mondays");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const merge = { type: "supersede/v1" as const, old: first, new: second };
    await commitOps(a.store, [buildOp({ clock: a.clock, device }, merge, null)]);
    await a.sync.syncOnce();
    const c = await joined(a, () => world.replica());
    await produce(a);
    await b.memory.forget(CTX, { id: second });
    await b.sync.push();
    await a.sync.syncOnce();
    return { a, c, first };
  }

  /** `c`'s transport with `answer` for the content of `opId`, and how often it was asked for. */
  function content(c: Replica, opId: string, answer?: Transport["getBody"]) {
    const inner = c.transport;
    const spy = spyOn(inner);
    const getBody: Transport["getBody"] = (id, part) => {
      const found = spy.transport.getBody(id, part);
      return id === opId && part === "content" && answer !== undefined ? answer(id, part) : found;
    };
    const asked = () => spy.bodies.filter((key) => key === `${opId}:content`).length;
    return { sync: syncOver(c, { ...inner, getBody }), asked };
  }

  it("is fetched once the tail makes its version a live head", async () => {
    const { a, c, first } = await unmerged();
    const committed = c.committed.count;
    await c.sync.syncOnce();
    expect(await textOf(a, first)).toBe("Deploy on Fridays");
    expect(await textOf(c, first)).toBe("Deploy on Fridays");
    expect(await heads(c)).toEqual(await heads(a));
    expect(c.committed.count).toBeGreaterThan(committed);
  });

  it("is asked for again after a failure that passes, without failing the cycle", async () => {
    const { c, first } = await unmerged();
    const offline = () => Promise.reject(new TransportError("offline", "made up outage"));
    await content(c, first, offline).sync.syncOnce();
    expect(await textOf(c, first)).toBeNull();
    await c.sync.syncOnce();
    expect(await textOf(c, first)).toBe("Deploy on Fridays");
  });

  it("is not stored when it does not hash to what the header says", async () => {
    const { c, first } = await unmerged();
    // Sealed under the group's key for this very op, so only the signed hash tells it apart.
    const forged = { text: "Made up by the relay", scope: SCOPE, kind: "fact", tags: [] };
    const plaintext = new TextEncoder().encode(JSON.stringify(forged));
    const bytes = c.crypto.seal({ opId: first, part: "content", plaintext });
    const wrong = content(c, first, async () => ({ kind: "ok", bytes }));
    await wrong.sync.syncOnce();
    expect(await textOf(c, first)).toBeNull();
  });

  it("is asked for once when the relay no longer has it", async () => {
    const { c, first } = await unmerged();
    const gone = content(c, first, async () => ({ kind: "gone" }));
    await gone.sync.syncOnce();
    await gone.sync.syncOnce();
    expect(gone.asked()).toBe(1);
    expect((await c.store.memories.get(first))?.status).toBe("live");
  });
});

describe("content a bootstrapping device holds in its pending queue", () => {
  const world = useWorld();

  it("is kept, also for a version that is no longer a head", async () => {
    const { a } = await world.pair();
    const c = await joined(a, () => world.replica());
    await c.sync.syncOnce(); // C knows who may sign
    a.clock.advance(HOUR_MS);
    const first = await write(a, "First made-up text");
    await a.memory.update(CTX, { id: first, text: "Second made-up text", source: "manual" });
    await a.sync.syncOnce();
    await c.sync.syncOnce(); // A's ops are an hour ahead of C's clock: held, with their text
    // A's two memory ops, and its wrap of the epoch for C.
    expect((await c.store.sync.pending()).map((e) => e.reason.kind)).toEqual(["clock-ahead", "clock-ahead", "clock-ahead"]);
    await produce(a);
    c.clock.advance(2 * HOUR_MS);
    const spy = spyOn(c.transport);

    await syncOver(c, spy.transport).syncOnce({ resync: true });

    expect(await textOf(c, first)).toBe("First made-up text");
    expect((await heads(c)).map((h) => h.text)).toEqual(["Second made-up text"]);
    expect(spy.bodies).toEqual([]);
  });
});
