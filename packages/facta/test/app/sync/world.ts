import { headerSigningInput, type OpHeader, type UnsignedOpHeader } from "@qvan-studio/facta-protocol";
import { beforeEach } from "vitest";
import { createMemoryRelay, type MemoryRelay } from "../../../src/adapters/transport-memory/index.ts";
import { TransportError } from "../../../src/core/ports/index.ts";
import { hlcAt } from "../../support/ops.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { CTX, enroll, makeReplica, SCOPE, START, startGroup, type OpenStore, type Replica } from "./replica.ts";

export const TEN_MINUTES = 600_000;
export const MARKER = "zebra-marker";
export const OP = "0194f7c2-0000-7000-8000-00000000000a";

export const offline = (): TransportError => new TransportError("offline", "made up outage");
export const bytesOf = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

export const write = async (from: Replica, what = `Use pnpm ${MARKER}`) =>
  (await from.memory.remember(CTX, { text: what, scope: SCOPE, source: "manual" })).id;
export const held = async (on: Replica) => (await on.store.sync.pending()).map((entry) => [entry.opId, entry.reason.kind]);
export const rejected = async (on: Replica) => (await on.store.sync.rejected(20)).map((e) => [e.opId, e.why]);

/** A header `a` signs over hand-made parts, pushed straight to the relay with its bodies. */
export async function handMade(
  a: Replica,
  opId: string,
  parts: { structure: unknown; content?: unknown; clear?: boolean },
  extra: Partial<UnsignedOpHeader> = {},
): Promise<OpHeader> {
  const seal = (part: "structure" | "content", value: unknown): Uint8Array => {
    const input = { opId, part, plaintext: bytesOf(value) };
    return parts.clear === true ? a.crypto.sealClear(input) : a.crypto.seal(input);
  };
  const structure = seal("structure", parts.structure);
  const content = seal("content", parts.content ?? null);
  const header = a.crypto.signHeader({
    v: 1,
    opId,
    hlc: hlcAt(START + 60_000),
    deviceId: a.deviceId,
    syncGroupId: a.syncGroupId(),
    structureHash: a.crypto.hash(structure),
    contentHash: a.crypto.hash(content),
    ...extra,
  });
  await a.transport.pushHeaders([header]);
  await a.transport.putBody(opId, "structure", structure);
  await a.transport.putBody(opId, "content", content);
  return header;
}

/** A header signed by a key nobody added, pushed without bodies. */
export async function strangerHeader(a: Replica, stranger: { publicKey: string; sign(m: Uint8Array): string }): Promise<void> {
  const unsigned: UnsignedOpHeader = {
    v: 1,
    opId: OP,
    hlc: hlcAt(START + 60_000),
    deviceId: stranger.publicKey,
    syncGroupId: a.syncGroupId(),
    structureHash: "A".repeat(43),
    contentHash: "A".repeat(43),
  };
  await a.transport.pushHeaders([{ ...unsigned, signature: stranger.sign(headerSigningInput(unsigned)) }]);
}

/** A fresh in-memory relay per test and replicas on it. Call inside `describe`. */
export function useWorld(openStore?: OpenStore) {
  const tempDir = useTempDirs();
  let current: MemoryRelay;
  let replicas: Replica[] = [];
  beforeEach(() => {
    current = createMemoryRelay();
    replicas = [];
  });
  const replica = async (startMs = START): Promise<Replica> => {
    const made = await makeReplica(await tempDir(), (client) => current.transportFor(client), startMs, openStore);
    replicas.push(made);
    return made;
  };
  return {
    relay: (): MemoryRelay => current,
    replicas: (): readonly Replica[] => replicas,
    replica,
    /** A registered and pushed, B enrolled and caught up. */
    async pair(): Promise<{ a: Replica; b: Replica }> {
      const [a, b] = [await replica(), await replica()];
      await startGroup(a);
      await a.sync.registerGroup();
      await enroll(a, b);
      await b.sync.pull();
      return { a, b };
    },
  };
}
