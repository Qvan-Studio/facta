import { createHash } from "node:crypto";
import { canonicalize, compareOrderKey, replayAccess, type CreateGroupRequest, type OpHeader } from "@qvan-studio/facta-protocol";
import {
  TransportError,
  type BodyPart,
  type BodyResult,
  type PullPage,
  type PushResult,
  type SnapshotListing,
  type Transport,
  type TransportErrorKind,
} from "../../core/ports/index.ts";
import type { Frontier } from "../../core/op/types.ts";
import { createMemoryPairing } from "./pairing.ts";

/*
 * A relay in memory, for tests. It keeps the relay's storage semantics (insert-or-ignore on opId,
 * rising hlc per device, body hashes, gone content, two snapshots) but checks no signature and no
 * trust: the in-process tests of the real relay cover those.
 */

const KEPT_SNAPSHOTS = 2;

interface Group {
  readonly genesisKey: string;
  readonly headers: Map<string, OpHeader>;
  readonly newest: Map<string, string>; // deviceId -> hlc
  readonly bodies: Map<string, Uint8Array>; // `${opId}:${part}`
  readonly gone: Set<string>; // opIds whose content was deleted
  snapshots: { readonly listing: SnapshotListing; readonly bytes: Uint8Array }[]; // newest first
}

export interface MemoryRelay {
  transportFor(client: { readonly deviceId: string; readonly syncGroupId: string }): Transport;
  /** Test hooks: what a hostile or broken relay could do. */
  tamperHeader(opId: string, patch: Partial<OpHeader>): void;
  tamperBody(opId: string, part: BodyPart): void;
  failNext(method: keyof Transport, error: Error): void;
}

const fail = (kind: TransportErrorKind, opId?: string): TransportError =>
  new TransportError(kind, `the memory relay refused: ${kind}`, undefined, undefined, opId);

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("base64url");

function addHeaders(group: Group, headers: readonly OpHeader[]): PushResult {
  const accepted: string[] = [];
  const duplicate: string[] = [];
  const added = new Map<string, OpHeader>();
  const newest = new Map(group.newest);
  for (const header of headers) {
    const known = added.get(header.opId) ?? group.headers.get(header.opId);
    if (known !== undefined) {
      if (canonicalize(known) !== canonicalize(header)) throw fail("conflict", header.opId);
      duplicate.push(header.opId);
      continue;
    }
    const last = newest.get(header.deviceId);
    if (last !== undefined && header.hlc <= last) throw fail("out-of-order", header.opId);
    newest.set(header.deviceId, header.hlc);
    added.set(header.opId, structuredClone(header));
    accepted.push(header.opId);
  }
  // All or nothing, like the relay's transaction.
  for (const [opId, header] of added) group.headers.set(opId, header);
  for (const [deviceId, hlc] of newest) group.newest.set(deviceId, hlc);
  return { accepted, duplicate };
}

function page(group: Group, since: Frontier, limit: number): PullPage {
  const after = [...group.headers.values()].filter((h) => h.hlc > (since[h.deviceId] ?? "")).sort(compareOrderKey);
  return { headers: structuredClone(after.slice(0, limit)), more: after.length > limit };
}

function putBody(group: Group, opId: string, part: BodyPart, bytes: Uint8Array): void {
  const header = group.headers.get(opId);
  if (header === undefined) throw fail("not-found");
  if (sha256(bytes) !== (part === "structure" ? header.structureHash : header.contentHash)) throw fail("hash-mismatch");
  if (part === "content" && group.gone.has(opId)) throw fail("gone");
  group.bodies.set(`${opId}:${part}`, Uint8Array.from(bytes));
}

function getBody(group: Group, opId: string, part: BodyPart): BodyResult {
  if (part === "content" && group.gone.has(opId)) return { kind: "gone" };
  const bytes = group.bodies.get(`${opId}:${part}`);
  return bytes === undefined ? { kind: "missing" } : { kind: "ok", bytes: Uint8Array.from(bytes) };
}

function deleteBodies(group: Group, opIds: readonly string[]): void {
  for (const opId of opIds.filter((id) => group.headers.has(id))) {
    group.bodies.delete(`${opId}:content`);
    group.gone.add(opId);
  }
}

function putSnapshot(group: Group, id: string, bytes: Uint8Array): void {
  if (group.snapshots.some((s) => s.listing.id === id)) throw fail("conflict");
  const { manifest, signature } = JSON.parse(new TextDecoder().decode(bytes)) as SnapshotListing;
  const listing = { id, manifest, signature, size: bytes.length };
  group.snapshots = [{ listing, bytes: Uint8Array.from(bytes) }, ...group.snapshots].slice(0, KEPT_SNAPSHOTS);
}

function getSnapshot(group: Group, id: string): Uint8Array {
  const found = group.snapshots.find((s) => s.listing.id === id);
  if (found === undefined) throw fail("not-found");
  return Uint8Array.from(found.bytes);
}

interface State {
  readonly groups: Map<string, Group>;
  readonly failures: Map<keyof Transport, Error>;
  readonly pairing: Transport["pairing"];
}

function createGroup({ groups }: State, { genesis, headers }: CreateGroupRequest): "created" | "exists" {
  if (groups.has(genesis.syncGroupId)) return "exists";
  const group: Group = { genesisKey: genesis.recoverySignKey, headers: new Map(), newest: new Map(), bodies: new Map(), gone: new Set(), snapshots: [] };
  addHeaders(group, headers);
  groups.set(genesis.syncGroupId, group);
  return "created";
}

/** As the relay finds them: by the recovery key the stored trust headers end with. */
function groupsOf({ groups }: State, key: string): string[] {
  return [...groups].flatMap(([id, group]) => {
    const { recoveryKey } = replayAccess({ recoveryKey: group.genesisKey }, [...group.headers.values()]);
    return recoveryKey === key ? [id] : [];
  });
}

function transportOf(state: State, syncGroupId: string): Transport {
  const call = async <T>(method: keyof Transport, run: () => T): Promise<T> => {
    const failure = state.failures.get(method);
    state.failures.delete(method);
    if (failure !== undefined) throw failure;
    return run();
  };
  const inGroup = <T>(method: keyof Transport, run: (group: Group) => T): Promise<T> =>
    call(method, () => {
      const group = state.groups.get(syncGroupId);
      if (group === undefined) throw fail("unauthorized");
      return run(group);
    });
  const transport: Transport = {
    pairing: state.pairing,
    as: () => transport, // no signature is checked here
    lookupGroups: (signer) => call("lookupGroups", () => groupsOf(state, signer.publicKey)),
    createGroup: (request) => call("createGroup", () => createGroup(state, request)),
    pushHeaders: (headers) => inGroup("pushHeaders", (g) => addHeaders(g, headers)),
    pullHeaders: (since, limit) => inGroup("pullHeaders", (g) => page(g, since, limit)),
    putBody: (opId, part, bytes) => inGroup("putBody", (g) => putBody(g, opId, part, bytes)),
    getBody: (opId, part) => inGroup("getBody", (g) => getBody(g, opId, part)),
    deleteBodies: (opIds) => inGroup("deleteBodies", (g) => deleteBodies(g, opIds)),
    putSnapshot: (id, bytes) => inGroup("putSnapshot", (g) => putSnapshot(g, id, bytes)),
    latestSnapshots: () => inGroup("latestSnapshots", (g) => g.snapshots.map((s) => structuredClone(s.listing))),
    getSnapshot: (id) => inGroup("getSnapshot", (g) => getSnapshot(g, id)),
  };
  return transport;
}

export function createMemoryRelay({ now = Date.now }: { readonly now?: () => number } = {}): MemoryRelay {
  const state: State = { groups: new Map(), failures: new Map(), pairing: createMemoryPairing(now) };
  const eachWith = (opId: string, run: (group: Group, header: OpHeader) => void): void => {
    for (const group of state.groups.values()) {
      const header = group.headers.get(opId);
      if (header !== undefined) run(group, header);
    }
  };
  return {
    transportFor: ({ syncGroupId }) => transportOf(state, syncGroupId),
    tamperHeader: (opId, patch) => eachWith(opId, (g, header) => g.headers.set(opId, { ...header, ...patch })),
    tamperBody: (opId, part) =>
      eachWith(opId, (g) => {
        const bytes = g.bodies.get(`${opId}:${part}`);
        if (bytes !== undefined) g.bodies.set(`${opId}:${part}`, bytes.map((b, i) => (i === 0 ? b ^ 1 : b)));
      }),
    failNext: (method, error) => void state.failures.set(method, error),
  };
}
