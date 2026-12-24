import type { OpHeader } from "./op/header.ts";
import type { DeviceId, OpId } from "./op/ids.ts";
import { sortByOrderKey } from "./op/order.ts";
import type { Op } from "./op/types.ts";
import { opSigner } from "./op/types.ts";

/*
 * The trusted-device list, replayed from DeviceAdd, DeviceRemove, KeyEpoch and RecoveryRotate.
 * Pure: signatures are assumed verified, and the signer is opSigner(op) = signerKey ?? deviceId.
 * Field names match the relay-side TrustState in packages/protocol.
 */
export interface TrustState {
  readonly recoveryKey: DeviceId; // current root (changes on recovery-rotate)
  readonly knownSigners: readonly DeviceId[]; // monotone admission set, sorted
  readonly trusted: readonly DeviceId[]; // current trusted devices, sorted (what the relay enforces)
  readonly ignored: readonly OpId[]; // trust ops not authorized at their position, order-key asc
}

/** What the replay reads of a trust op, from an op or from its signed header. */
interface TrustEntry {
  readonly opId: OpId;
  readonly hlc: string;
  readonly deviceId: DeviceId; // the author
  readonly signer: DeviceId;
  readonly type: NonNullable<OpHeader["trustType"]>;
  readonly subject?: DeviceId; // absent on a key-epoch
}

/** Undefined for an op that is not a trust op. */
function entryOfOp(op: Op): TrustEntry | undefined {
  const s = op.structure;
  const entry = { opId: op.opId, hlc: op.hlc, deviceId: op.deviceId, signer: opSigner(op) };
  if (s.type === "device-add/v1") return { ...entry, type: "device-add", subject: s.key };
  if (s.type === "device-remove/v1") return { ...entry, type: "device-remove", subject: s.key };
  if (s.type === "recovery-rotate/v1") return { ...entry, type: "recovery-rotate", subject: s.signPublicKey };
  return s.type === "key-epoch/v1" ? { ...entry, type: "key-epoch" } : undefined;
}

function entryOfHeader(header: OpHeader): TrustEntry | undefined {
  const { opId, hlc, deviceId, trustType: type, subjectKey } = header;
  if (type === undefined) return undefined;
  const entry = { opId, hlc, deviceId, signer: header.signerKey ?? deviceId, type };
  return subjectKey === undefined ? entry : { ...entry, subject: subjectKey };
}

/** The key a DeviceAdd or RecoveryRotate admits as a signer, if the entry is one of those. */
const admittedSubject = ({ type, subject }: TrustEntry): DeviceId | undefined =>
  type === "device-add" || type === "recovery-rotate" ? subject : undefined;

/** Fixpoint: the genesis recovery key, plus the subject of every add or rotate whose signer is
 *  already in the set. Removals never shrink it, and the result does not depend on op order. */
function admit(entries: readonly TrustEntry[], genesisRecoveryKey: DeviceId): DeviceId[] {
  const known = new Set<DeviceId>([genesisRecoveryKey]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const entry of entries) {
      const subject = admittedSubject(entry);
      if (subject === undefined || known.has(subject) || !known.has(entry.signer)) continue;
      known.add(subject);
      changed = true;
    }
  }
  return [...known].sort();
}

interface Walk {
  readonly recoveryKey: DeviceId;
  readonly trusted: ReadonlySet<DeviceId>;
}

/** One entry applied to the walk state; undefined when it is not authorized at this point. */
function step(walk: Walk, { type, signer, subject }: TrustEntry): Walk | undefined {
  const byTrusted = walk.trusted.has(signer);
  const authorized = type === "key-epoch" ? byTrusted : byTrusted || signer === walk.recoveryKey;
  if (!authorized) return undefined;
  if (subject === undefined) return walk;
  switch (type) {
    case "device-add":
      return { ...walk, trusted: new Set([...walk.trusted, subject]) };
    case "device-remove":
      return { ...walk, trusted: new Set([...walk.trusted].filter((key) => key !== subject)) };
    case "recovery-rotate":
      return { ...walk, recoveryKey: subject };
    default:
      return walk;
  }
}

function replay(found: readonly TrustEntry[], genesisRecoveryKey: DeviceId): TrustState {
  const entries = sortByOrderKey(found);
  let walk: Walk = { recoveryKey: genesisRecoveryKey, trusted: new Set() };
  const ignored: OpId[] = [];
  for (const entry of entries) {
    const next = step(walk, entry);
    if (next === undefined) ignored.push(entry.opId);
    else walk = next;
  }
  return {
    recoveryKey: walk.recoveryKey,
    knownSigners: admit(entries, genesisRecoveryKey),
    trusted: [...walk.trusted].sort(),
    ignored,
  };
}

/** trustOps: applied ops; they are sorted by order key here and non-trust ops are skipped.
 *  genesisRecoveryKey: the recovery signing key the group was created with. */
export const buildTrustedDevices = (trustOps: readonly Op[], genesisRecoveryKey: DeviceId): TrustState =>
  replay(trustOps.flatMap((op) => entryOfOp(op) ?? []), genesisRecoveryKey);

/** The same replay over signed headers, for a group whose ops this device has not opened. */
export const trustFromHeaders = (headers: readonly OpHeader[], genesisRecoveryKey: DeviceId): TrustState =>
  replay(headers.flatMap((header) => entryOfHeader(header) ?? []), genesisRecoveryKey);
