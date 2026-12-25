import { expect } from "vitest";
import { CTX, enroll, heads, SCOPE, startGroup, type Replica } from "./replica.ts";

/** A registers and writes, B joins and pulls, then B writes back. Over any relay. */
export async function twoReplicaScenario(a: Replica, b: Replica, marker: string): Promise<void> {
  await a.memory.remember(CTX, { text: `${marker} written before sync`, scope: SCOPE, source: "manual" });
  await startGroup(a);
  expect(await a.sync.registerGroup()).toBe("registered");
  expect(await a.sync.registerGroup()).toBe("already-registered");
  const first = await a.memory.remember(CTX, { text: `Use pnpm ${marker}`, scope: SCOPE, source: "manual" });
  await a.memory.pin(CTX, { id: first.id, value: true });
  await a.memory.update(CTX, { id: first.id, text: `Use bun ${marker}`, source: "manual" });
  await enroll(a, b);
  await a.sync.syncOnce();

  const pulled = await b.sync.pull();
  expect(pulled.rejected).toBe(0);
  expect(await b.store.sync.pending()).toEqual([]);
  expect(await heads(b)).toEqual(await heads(a));
  expect((await heads(b)).map((h) => [h.text, h.pinned])).toContainEqual([`Use bun ${marker}`, true]);
  expect(await heads(b)).toHaveLength(2);
  expect(b.committed.count).toBeGreaterThan(0);

  await b.memory.remember(CTX, { text: `Tabs, not spaces ${marker}`, scope: SCOPE, source: "agent" });
  expect(await b.sync.push()).toEqual({ pushed: 1, conflicts: 0 });
  await a.sync.pull();
  expect(await heads(a)).toEqual(await heads(b));
  expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
  expect(await b.store.sync.outboxCount(b.deviceId)).toBe(0);
}
