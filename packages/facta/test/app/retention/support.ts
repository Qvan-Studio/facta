import { beforeEach } from "vitest";
import { createMemoryRelay, type MemoryRelay } from "../../../src/adapters/transport-memory/index.ts";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { createRetentionService } from "../../../src/app/retention.ts";
import { DAY_MS } from "../../../src/core/keeper.ts";
import type { HistoryRetention, TouchKind } from "../../../src/core/op/types.ts";
import type { BodyPart, Transport } from "../../../src/core/ports/index.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { CTX, enroll, makeReplica, SCOPE, startGroup, type Connect, type Replica } from "../sync/replica.ts";

/* Replicas with a record of what each asked of the relay. */

export interface Calls {
  /** `push:<opId>`, `put:<opId>:<part>`, `get:<opId>:<part>`, `delete:<opId>`, in call order. */
  readonly log: string[];
}

function recording(inner: Transport, { log }: Calls): Transport {
  return {
    ...inner,
    pushHeaders: (headers) => (log.push(...headers.map((h) => `push:${h.opId}`)), inner.pushHeaders(headers)),
    putBody: (opId, part, bytes) => (log.push(`put:${opId}:${part}`), inner.putBody(opId, part, bytes)),
    getBody: (opId, part) => (log.push(`get:${opId}:${part}`), inner.getBody(opId, part)),
    deleteBodies: (opIds) => (log.push(...opIds.map((id) => `delete:${id}`)), inner.deleteBodies(opIds)),
  };
}

export type Device = Replica & { readonly calls: Calls };

export async function device(dir: string, connect: Connect): Promise<Device> {
  const calls: Calls = { log: [] };
  const replica = await makeReplica(dir, (client) => recording(connect(client), calls));
  // Spreading would freeze the replica's lazy getters, so the field is added to the object.
  return Object.defineProperty(replica as Device, "calls", { value: calls });
}

export const deleted = (on: Device): string[] => on.calls.log.filter((c) => c.startsWith("delete:")).map((c) => c.slice(7));
export const fetched = (on: Device, opId: string, part: BodyPart): number =>
  on.calls.log.filter((c) => c === `get:${opId}:${part}`).length;

export async function contentOnRelay(on: Replica, opId: string): Promise<"ok" | "missing" | "gone"> {
  return (await on.transport.getBody(opId, "content")).kind;
}

export const passDays = (days: number, ...replicas: Replica[]): void => replicas.forEach((r) => r.clock.advance(days * DAY_MS));

export const retention = (on: Replica) =>
  createRetentionService({ store: on.store, transport: on.transport, clock: on.clock, log: () => undefined });

/** Both directions, twice over, so that deletes queued by a pull are sent too. */
export async function converge(...replicas: Replica[]): Promise<void> {
  for (let round = 0; round < 2; round++) for (const replica of replicas) await replica.sync.syncOnce();
}

export async function remember(on: Replica, text: string, source: "agent" | "manual" = "agent"): Promise<string> {
  return (await on.memory.remember(CTX, { text, scope: SCOPE, source })).id;
}
export const revise = async (on: Replica, id: string, text: string): Promise<string> =>
  (await on.memory.update(CTX, { id, text, source: "manual" })).id;

export async function recalled(on: Replica, query: string): Promise<string[]> {
  return (await on.memory.recall(CTX, { query, currentScope: SCOPE, recordUse: false })).memories.map((m) => m.text);
}
export const contextText = async (on: Replica): Promise<string> =>
  (await on.memory.context(CTX, { currentScope: SCOPE })).text;
export const versionTexts = async (on: Replica, id: string): Promise<(string | null)[]> =>
  (await on.store.memories.chain(id)).map((v) => v.content?.text ?? null);

const appDeps = (on: Replica) => ({ clock: on.clock, device: { deviceId: on.deviceId, syncGroupId: on.syncGroupId() } });

export async function setHistory(on: Replica, value: HistoryRetention): Promise<void> {
  await commitOps(on.store, [buildOp(appDeps(on), { type: "group-setting/v1", key: "history", value }, null)]);
}
export async function touch(on: Replica, chain: string, kind: TouchKind = "used"): Promise<void> {
  await commitOps(on.store, [buildOp(appDeps(on), { type: "touch/v1", chain, kind }, null)]);
}

export interface Pair {
  readonly a: Device;
  readonly b: Device;
}

/** A registered and pushed, B enrolled and caught up, over whatever `connect` reaches. */
export async function pairOn(tempDir: () => Promise<string>, connect: Connect): Promise<Pair> {
  const [a, b] = [await device(await tempDir(), connect), await device(await tempDir(), connect)];
  await startGroup(a);
  await a.sync.registerGroup();
  await enroll(a, b);
  await b.sync.pull();
  return { a, b };
}

/** A fresh in-memory relay per test. Call inside `describe`. */
export function useDevices() {
  const tempDir = useTempDirs();
  let relay: MemoryRelay;
  beforeEach(() => {
    relay = createMemoryRelay();
  });
  const connect: Connect = (client) => relay.transportFor(client);
  return {
    tempDir,
    connect,
    pair: () => pairOn(tempDir, connect),
    device: async () => device(await tempDir(), connect),
  };
}
