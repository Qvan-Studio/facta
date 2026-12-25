import { expect } from "vitest";
import { readHeads, readSyncStatus } from "../../../src/app/sync/status.ts";
import { enroll } from "../sync/replica.ts";
import {
  contentOnRelay, converge, deleted, fetched, passDays, recalled, remember, retention, revise, versionTexts,
  type Device, type Pair,
} from "./support.ts";

/* The design's named scenarios, run over transport-memory and over the real relay. */

const TEXT = "Use pnpm in this repo";

/**
 * docs/design.md, "Prune": a memory recalled on A within the window is never expired by B's prune,
 * even when A was offline when B ran it. `first` is what A does when it comes back.
 */
export async function keeperAcrossDevices({ a, b }: Pair, first: "push" | "pull"): Promise<void> {
  const id = await remember(a, TEXT);
  await converge(a, b);
  passDays(200, a, b);
  const offline = await a.memory.recall({ agent: "test-agent" }, { query: "pnpm", currentScope: "repo:acme/widgets" });
  expect(offline.memories.map((m) => m.text)).toEqual([TEXT]);
  passDays(1, a, b); // B prunes after A's recall, not in the same instant
  expect((await b.memory.prune({ agent: "daemon" })).expired).toEqual([id]);
  await b.sync.syncOnce();

  if (first === "push") await a.sync.push();
  else await a.sync.pull();
  await converge(a, b);
  for (const each of [a, b]) await retention(each).sweepExpired();
  await converge(a, b);

  for (const each of [a, b]) {
    expect(await recalled(each, "pnpm")).toEqual([TEXT]);
    expect((await each.store.memories.get(id))?.status).toBe("live");
  }
  expect(await readHeads(a)).toEqual(await readHeads(b));
  expect([...deleted(a), ...deleted(b)]).toEqual([]);
}

/** A forgets: gone on A at once, on the relay after the Forget is there, on B on apply, on a new C never fetched twice. */
export async function forgetOverSync({ a, b }: Pair, makeDevice: () => Promise<Device>): Promise<void> {
  const first = await remember(a, TEXT);
  const second = await revise(a, first, "Use pnpm 9 in this repo");
  await converge(a, b);
  expect(await versionTexts(b, first)).toEqual([TEXT, "Use pnpm 9 in this repo"]);

  await a.memory.forget({ agent: "test-agent" }, { id: second });
  expect(await versionTexts(a, first)).toEqual([null, null]);
  expect(await contentOnRelay(a, first)).toBe("ok");
  a.calls.log.length = 0;
  await a.sync.syncOnce();
  const forgetOp = (await a.store.ops.forComponent(first)).find((op) => op.structure.type === "forget/v1")!;
  const order = a.calls.log;
  expect(order.indexOf(`push:${forgetOp.opId}`)).toBeGreaterThanOrEqual(0);
  expect(order.indexOf(`delete:${first}`)).toBeGreaterThan(order.indexOf(`put:${forgetOp.opId}:content`));
  expect(deleted(a).sort()).toEqual([first, second].sort());
  expect([await contentOnRelay(a, first), await contentOnRelay(a, second)]).toEqual(["gone", "gone"]);

  await b.sync.syncOnce();
  expect(await versionTexts(b, first)).toEqual([null, null]);

  const c = await makeDevice();
  await enroll(a, c);
  await c.sync.pull();
  await c.sync.pull();
  expect(await versionTexts(c, first)).toEqual([null, null]);
  expect([await c.store.sync.pending(), await c.store.sync.contentGone()]).toEqual([[], []]);
  for (const id of [first, second]) expect([fetched(c, id, "content"), fetched(c, id, "structure")]).toEqual([1, 1]);
  expect((await c.store.memories.chain(first)).map((v) => v.status)).toEqual(["forgotten", "forgotten"]);
}

/** B revises while A forgets: B drops its own version too, deletes it on the relay and lists it. */
export async function forgetConcurrentRevise({ a, b }: Pair): Promise<void> {
  const first = await remember(a, TEXT);
  await converge(a, b);
  const revised = await revise(b, first, "Use bun in this repo");
  await a.memory.forget({ agent: "test-agent" }, { id: first });
  await a.sync.syncOnce();
  await converge(b, a);

  for (const each of [a, b]) expect(await versionTexts(each, first)).toEqual([null, null]);
  expect(deleted(b)).toContain(revised);
  expect(await contentOnRelay(a, revised)).toBe("gone");
  const status = await readSyncStatus({
    store: b.store, clock: b.clock, crypto: b.crypto, localDeviceId: b.deviceId, relayUrl: null, mode: "manual",
    loop: { state: "idle", lastPushAt: null, lastPullAt: null, nextAttemptAt: null, lastError: null },
    indexingBacklog: () => Promise.resolve(0),
  });
  expect(status.droppedVersions.map((v) => v.versionId)).toEqual([revised]);
}
