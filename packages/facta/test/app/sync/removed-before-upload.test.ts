import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { createSyncService } from "../../../src/app/sync/index.ts";
import type { Store, Transport } from "../../../src/core/ports/index.ts";
import { CTX, heads, type Replica } from "./replica.ts";
import { held, MARKER, offline, useWorld, write } from "./world.ts";

/* Content that a Forget or Trim removed after it was sealed never leaves the device. */

/** Which call of the push fails: before the headers arrive, or between them and the bodies. */
const FAILURES = ["pushHeaders", "putBody"] as const;

const NEW_TEXT = "Use bun instead";

const forget = async (a: Replica, id: string): Promise<void> => void (await a.memory.forget(CTX, { id }));

const trim = async (a: Replica, id: string): Promise<void> => {
  const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
  await commitOps(a.store, [buildOp({ clock: a.clock, device }, { type: "trim/v1", version: id }, null)]);
};

const REMOVALS = [
  { name: "Forget", remove: forget, revise: false },
  { name: "Trim", remove: trim, revise: true },
] as const;

/** A transport that notes which parts of `id` were uploaded. */
function spying(a: Replica, id: string): { transport: Transport; parts: string[] } {
  const parts: string[] = [];
  const transport: Transport = {
    ...a.transport,
    putBody: (opId, part, bytes) => {
      if (opId === id) parts.push(part);
      return a.transport.putBody(opId, part, bytes);
    },
  };
  return { transport, parts };
}

/** The database and its WAL, to look for bytes that should have left them. */
async function databaseBytes(dir: string): Promise<Buffer> {
  const names = (await readdir(dir)).filter((name) => name.startsWith("facta.db"));
  return Buffer.concat(await Promise.all(names.map((name) => readFile(join(dir, name)))));
}

describe("content removed after it was sealed", () => {
  const opened: { dir: string; store: Store }[] = [];
  const world = useWorld(async (dir) => {
    const store = await createSqliteStore({ path: join(dir, "facta.db") });
    opened.push({ dir, store });
    return store;
  });
  afterEach(async () => {
    for (const { store } of opened.splice(0)) await store.close();
  });

  const cases = REMOVALS.flatMap((removal) => FAILURES.map((failing) => ({ ...removal, failing })));

  it.each(cases)("$name after a push that failed at $failing: nothing of it is uploaded", async (c) => {
    const { a, b } = await world.pair();
    const id = await write(a);
    if (c.revise) await a.memory.update(CTX, { id, text: NEW_TEXT, source: "manual" });
    world.relay().failNext(c.failing, offline());
    await expect(a.sync.push()).rejects.toThrow("made up outage");
    const sealed = Buffer.from((await a.store.sync.envelope(id))!.contentCiphertext!);
    const dir = opened[0]!.dir;
    expect((await databaseBytes(dir)).includes(sealed.subarray(0, 64))).toBe(true);
    await b.sync.pull(); // what the relay has so far

    await c.remove(a, id);
    expect((await a.store.sync.envelope(id))!.contentCiphertext).toBeNull();
    const after = await databaseBytes(dir);
    expect(after.includes(sealed.subarray(0, 64))).toBe(false);
    expect(after.includes(MARKER)).toBe(false);

    const { transport, parts } = spying(a, id);
    await a.restart(transport).push();
    expect(parts).toEqual(["structure"]);
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
    expect(await b.transport.getBody(id, "content")).toEqual({ kind: "gone" });

    await b.sync.pull();
    expect(await held(b)).toEqual([]);
    expect(await heads(b)).toEqual(await heads(a));
    expect(await b.store.memories.get(id)).toEqual(await a.store.memories.get(id));
    expect((await b.store.memories.get(id))!.content).toBeNull();
  });

  it("is not sealed into the envelope when it is removed while the push runs", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    let removed = false;
    const racing: Store = {
      ...a.store,
      sync: {
        ...a.store.sync,
        async outbox(deviceId, limit) {
          const entries = await a.store.sync.outbox(deviceId, limit);
          if (!removed) await forget(a, id);
          removed = true;
          return entries;
        },
      },
    };
    const { transport, parts } = spying(a, id);
    await createSyncService({ ...a.deps(transport), store: racing }).push();
    expect((await a.store.sync.envelope(id))!.contentCiphertext).toBeNull();
    expect(parts).toEqual(["structure"]);
    await a.restart().push(); // the Forget was written after the outbox was read
    await b.sync.pull();
    expect(await held(b)).toEqual([]);
    expect(await heads(b)).toEqual(await heads(a));
  });

  it("asks again for the delete when the relay could not be told", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    world.relay().failNext("pushHeaders", offline());
    await expect(a.sync.push()).rejects.toThrow("made up outage");
    await forget(a, id);
    world.relay().failNext("deleteBodies", offline());
    await expect(a.sync.push()).rejects.toThrow("made up outage");
    await a.restart().push();
    await b.sync.pull();
    expect(await held(b)).toEqual([]);
    expect(await heads(b)).toEqual(await heads(a));
  });
});
