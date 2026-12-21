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

const TRUST_TYPES: ReadonlySet<string> = new Set([
  "device-add/v1",
  "device-remove/v1",
  "key-epoch/v1",
  "recovery-rotate/v1",
]);

function isTrustOp(op: Op): boolean {
  return TRUST_TYPES.has(op.structure.type);
}

/** The key a DeviceAdd or RecoveryRotate admits as a signer, if the op is one of those. */
function admittedSubject(op: Op): DeviceId | undefined {
  const s = op.structure;
  if (s.type === "device-add/v1") return s.key;
  if (s.type === "recovery-rotate/v1") return s.signPublicKey;
  return undefined;
}

/** Fixpoint: the genesis recovery key, plus the subject of every add or rotate whose signer is
 *  already in the set. Removals never shrink it, and the result does not depend on op order. */
function admit(trustOps: readonly Op[], genesisRecoveryKey: DeviceId): DeviceId[] {
  const known = new Set<DeviceId>([genesisRecoveryKey]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const op of trustOps) {
      const subject = admittedSubject(op);
      if (subject === undefined || known.has(subject) || !known.has(opSigner(op))) continue;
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

/** One op applied to the walk state; undefined when the op is not authorized at this point. */
function step(walk: Walk, op: Op): Walk | undefined {
  const signer = opSigner(op);
  const s = op.structure;
  const byTrusted = walk.trusted.has(signer);
  const authorized = s.type === "key-epoch/v1" ? byTrusted : byTrusted || signer === walk.recoveryKey;
  if (!authorized) return undefined;
  switch (s.type) {
    case "device-add/v1":
      return { ...walk, trusted: new Set([...walk.trusted, s.key]) };
    case "device-remove/v1":
      return { ...walk, trusted: new Set([...walk.trusted].filter((key) => key !== s.key)) };
    case "recovery-rotate/v1":
      return { ...walk, recoveryKey: s.signPublicKey };
    default:
      return walk;
  }
}

/** trustOps: applied ops; they are sorted by order key here and non-trust ops are skipped.
 *  genesisRecoveryKey: the recovery signing key the group was created with. */
export function buildTrustedDevices(trustOps: readonly Op[], genesisRecoveryKey: DeviceId): TrustState {
  const ops = sortByOrderKey(trustOps.filter(isTrustOp));
  let walk: Walk = { recoveryKey: genesisRecoveryKey, trusted: new Set() };
  const ignored: OpId[] = [];
  for (const op of ops) {
    const next = step(walk, op);
    if (next === undefined) ignored.push(op.opId);
    else walk = next;
  }
  return {
    recoveryKey: walk.recoveryKey,
    knownSigners: admit(ops, genesisRecoveryKey),
    trusted: [...walk.trusted].sort(),
    ignored,
  };
}
