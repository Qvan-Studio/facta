import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { CTX, SCOPE, type Replica } from "../sync/replica.ts";

const remember = async (on: Replica, text: string) =>
  (await on.memory.remember(CTX, { text, scope: SCOPE, source: "manual" })).id;

export interface History {
  readonly kept: string; // pinned, and revised twice
  readonly forgotten: string;
  readonly fork: readonly [string, string]; // the two successors
  readonly trimmed: string; // an old version with a Trim
}

const newest = async (on: Replica, prefix: string) =>
  (await on.store.memories.heads({}, { limit: 100 })).items.find((m) => m.content?.text.startsWith(prefix))!.id;

/** Forgets, a trim, a pin and a fork, written by A and B and synced to the relay and to both. */
export async function richHistory(a: Replica, b: Replica): Promise<History> {
  const first = await remember(a, "Use npm in this repository");
  await a.memory.update(CTX, { id: first, text: "Use pnpm in this repository", source: "manual" });
  const second = await newest(a, "Use pnpm");
  await a.memory.update(CTX, { id: second, text: "Use bun in this repository", source: "manual" });
  const kept = await newest(a, "Use bun");
  await a.memory.pin(CTX, { id: kept, value: true });
  const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
  await commitOps(a.store, [buildOp({ clock: a.clock, device }, { type: "trim/v1", version: first }, null)]);
  const forgotten = await remember(a, "The staging host is made up");
  await a.memory.forget(CTX, { id: forgotten });
  const shared = await remember(a, "Deploy on Fridays");
  await a.sync.syncOnce();
  await b.sync.syncOnce();
  await a.memory.update(CTX, { id: shared, text: "Deploy on Mondays, says A", source: "manual" });
  b.clock.advance(1000);
  await b.memory.update(CTX, { id: shared, text: "Deploy on Tuesdays, says B", source: "manual" });
  const fork = [await newest(a, "Deploy on Mondays"), await newest(b, "Deploy on Tuesdays")] as const;
  await a.sync.syncOnce();
  await b.sync.syncOnce();
  await a.sync.syncOnce();
  return { kept, forgotten, fork, trimmed: first };
}
