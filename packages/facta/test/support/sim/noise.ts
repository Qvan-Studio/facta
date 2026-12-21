import { newUuidV7, type MemoryId } from "../../../src/core/op/ids.ts";
import { compareOrderKey } from "../../../src/core/op/order.ts";
import type { MemoryContent, Structure } from "../../../src/core/op/types.ts";
import type { ChainState, VersionState } from "../../../src/core/reduce/index.ts";
import type { NoiseAction } from "./commands.ts";
import { DEVICE, NOISE_DEVICES } from "./fixtures.ts";
import type { SimReplica } from "./replica.ts";

/** What a noise action asks the replica to author; null when the action has no candidate. */
export interface Authored {
  readonly structure: Structure;
  readonly content: MemoryContent | null;
}

interface Candidate {
  readonly version: VersionState;
  readonly chain: ChainState;
}

const NOISE_CONTENT: MemoryContent = { text: "noise note", scope: "global", kind: "fact", tags: [] };
const DEVICE_KEM_KEY = "kem-public-key-for-tests";
const MAX_EPOCH_RECIPIENTS = 64;

/** Non-forgotten versions of the replica's own view, authored by A, B or C and not reserved. */
function candidates(replica: SimReplica, reserved: ReadonlySet<MemoryId>): Candidate[] {
  const states = [...replica.components().values()].sort((a, b) =>
    a.componentId < b.componentId ? -1 : a.componentId > b.componentId ? 1 : 0,
  );
  return states.flatMap((state) =>
    state.versions.flatMap((version) => {
      if (version.status === "forgotten" || reserved.has(version.id)) return [];
      if (!NOISE_DEVICES.includes(version.deviceId)) return [];
      const chain = state.chains.find((c) => c.versionIds.includes(version.id));
      return chain === undefined ? [] : [{ version, chain }];
    }),
  );
}

function pickFrom<T>(items: readonly T[], pick: number): T | undefined {
  return items.length === 0 ? undefined : items[pick % items.length];
}

const asKey = (v: VersionState) => ({ hlc: v.hlc, deviceId: v.deviceId, opId: v.id });

/** The emission rule: only the device that authored the newer of the two heads emits
 *  Supersede{older, newer}. */
function supersedeFor(replica: SimReplica, all: readonly Candidate[], a: number, b: number): Authored | null {
  const heads = all.filter((c) => c.version.id === c.chain.headId);
  if (heads.length < 2 || a % heads.length === b % heads.length) return null;
  const [x, y] = [heads[a % heads.length]!.version, heads[b % heads.length]!.version];
  const [older, newer] = compareOrderKey(asKey(x), asKey(y)) < 0 ? [x, y] : [y, x];
  if (newer.deviceId !== replica.deviceId) return null;
  return { structure: { type: "supersede/v1", old: older.id, new: newer.id }, content: null };
}

function viaCandidate(all: readonly Candidate[], pick: number, build: (c: Candidate) => Structure): Authored | null {
  const found = pickFrom(all, pick);
  return found === undefined ? null : { structure: build(found), content: null };
}

function groupDeviceOp(replica: SimReplica, structure: Structure): Authored | null {
  return replica.deviceId === DEVICE.A ? { structure, content: null } : null;
}

function keyEpochFor(replica: SimReplica): Authored {
  const recipients = replica.group().trust.trusted.slice(0, MAX_EPOCH_RECIPIENTS);
  return {
    structure: {
      type: "key-epoch/v1",
      epochId: newUuidV7(replica.clock.wallMs(), replica.clock.randomBytes(10)),
      wrappedKeys: recipients.map((recipient, i) => ({ recipient, wrapped: `wrapped-key-${i}` })),
    },
    content: null,
  };
}

function memoryOp(replica: SimReplica, action: NoiseAction, all: readonly Candidate[]): Authored | null {
  const createdAt = replica.clock.wallMs();
  if (action.op === "remember") {
    return { structure: { type: "remember/v1", createdAt, source: action.source }, content: NOISE_CONTENT };
  }
  if (action.op !== "revise") return null;
  const found = pickFrom(all, action.pick);
  if (found === undefined) return null;
  const source = found.version.source === "manual" ? "manual" : "agent";
  return { structure: { type: "revise/v1", prev: found.version.id, createdAt, source }, content: NOISE_CONTENT };
}

/** Resolve a noise action against the replica's own view. Never picks a pseudo-device's or a
 *  reserved memory. */
export function noiseStructure(
  replica: SimReplica,
  action: NoiseAction,
  reserved: ReadonlySet<MemoryId>,
): Authored | null {
  const all = candidates(replica, reserved);
  switch (action.op) {
    case "remember":
    case "revise":
      return memoryOp(replica, action, all);
    case "supersede":
      return supersedeFor(replica, all, action.pickA, action.pickB);
    case "forget":
      return viaCandidate(all, action.pick, (c) => ({
        type: "forget/v1",
        target: c.version.id,
        versions: [...c.chain.versionIds],
      }));
    case "pin":
      return viaCandidate(all, action.pick, (c) => ({ type: "pin/v1", chain: c.version.id, value: action.value }));
    case "touch":
      return viaCandidate(all, action.pick, (c) => ({ type: "touch/v1", chain: c.version.id, kind: action.kind }));
    case "expire":
      return viaCandidate(all, action.pick, (c) => ({
        type: "expire/v1",
        chain: c.version.id,
        cutoff: replica.clock.wallMs() - action.cutoffBackMs,
      }));
    case "trim":
      return viaCandidate(
        all.filter((c) => c.version.id !== c.chain.headId),
        action.pick,
        (c) => ({ type: "trim/v1", version: c.version.id }),
      );
    case "group-setting":
      return { structure: { type: "group-setting/v1", key: "history", value: action.value }, content: null };
    case "device-add-l":
      return groupDeviceOp(replica, {
        type: "device-add/v1",
        key: DEVICE.L,
        kemPublicKey: DEVICE_KEM_KEY,
        name: "laptop",
      });
    case "device-remove-l":
      return groupDeviceOp(replica, { type: "device-remove/v1", key: DEVICE.L });
    case "key-epoch":
      return keyEpochFor(replica);
  }
}
