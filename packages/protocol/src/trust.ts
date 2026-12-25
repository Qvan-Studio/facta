import type { OpHeader } from "./header.ts";

/*
 * The trusted-device list, replayed from the plaintext trust headers. The relay and every replica
 * must reach the same list (docs/design.md, "Encryption and trust"), so this is pure: input order
 * does not matter, signatures are assumed already verified, and the signer of a trust op is
 * `signerKey`, which may differ from the author `deviceId`.
 *
 * The client core cannot import this module (it may import protocol types only), so
 * packages/facta/src/core/trust.ts re-implements the same rules and test/golden/trust.json holds
 * the two equal.
 */

export interface TrustRoot {
  readonly recoveryKey: string; // the genesis recovery signing key
}
export type TrustHeader = Pick<OpHeader, "opId" | "hlc" | "deviceId" | "trustType" | "subjectKey" | "signerKey">;
type OrderKeyed = Pick<OpHeader, "hlc" | "deviceId" | "opId">;

export interface TrustState {
  readonly recoveryKey: string; // current root (changes on recovery-rotate)
  readonly knownSigners: readonly string[]; // monotone admission set, sorted
  readonly trusted: readonly string[]; // current trusted devices, sorted (what the relay enforces)
  readonly ignored: readonly string[]; // opIds whose signer was not authorized at their position, order-key ascending
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Total order `(hlc, deviceId, opId)`, comparing UTF-16 code units (never localeCompare). */
export function compareOrderKey(a: OrderKeyed, b: OrderKeyed): number {
  return cmp(a.hlc, b.hlc) || cmp(a.deviceId, b.deviceId) || cmp(a.opId, b.opId);
}

const signerOf = (h: TrustHeader): string => h.signerKey ?? h.deviceId;

/** The key a device-add or recovery-rotate admits as a signer. */
function admittedSubject(h: TrustHeader): string | undefined {
  return h.trustType === "device-add" || h.trustType === "recovery-rotate" ? h.subjectKey : undefined;
}

/** Fixpoint: the root, plus the subject of every add or rotate whose signer is already in the set.
 *  Removals never shrink it, and the result does not depend on order. */
function admit(headers: readonly TrustHeader[], root: string): string[] {
  const known = new Set<string>([root]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const h of headers) {
      const subject = admittedSubject(h);
      if (subject === undefined || known.has(subject) || !known.has(signerOf(h))) continue;
      known.add(subject);
      changed = true;
    }
  }
  return [...known].sort();
}

/** Who may act at one point of the replay. */
export interface TrustAccess {
  readonly recoveryKey: string;
  readonly trusted: ReadonlySet<string>;
}

interface Walk {
  recoveryKey: string;
  readonly trusted: Set<string>;
}

/** Applies one header to a walk its caller owns; false when its signer is not authorized here. */
function step(walk: Walk, h: TrustHeader): boolean {
  const signer = signerOf(h);
  const byTrusted = walk.trusted.has(signer);
  const authorized = h.trustType === "key-epoch" ? byTrusted : byTrusted || signer === walk.recoveryKey;
  if (!authorized) return false;
  const subject = h.subjectKey;
  if (subject === undefined) return true;
  if (h.trustType === "device-add") walk.trusted.add(subject);
  else if (h.trustType === "device-remove") walk.trusted.delete(subject);
  else if (h.trustType === "recovery-rotate") walk.recoveryKey = subject;
  return true;
}

/**
 * One header after everything already replayed into `access`, without changing `access`; undefined
 * when its signer is not authorized. The same as a full replay only if `header` sorts after them all.
 */
export function applyTrustStep(access: TrustAccess, header: TrustHeader): TrustAccess | undefined {
  const walk: Walk = { recoveryKey: access.recoveryKey, trusted: new Set(access.trusted) };
  return step(walk, header) ? walk : undefined;
}

/** `replayTrust` without `knownSigners`, whose fixpoint the relay has no use for. */
export function replayAccess(root: TrustRoot, headers: readonly TrustHeader[]): TrustAccess & { readonly ignored: readonly string[] } {
  const walk: Walk = { recoveryKey: root.recoveryKey, trusted: new Set() };
  const ignored: string[] = [];
  for (const h of headers.filter((h) => h.trustType !== undefined).sort(compareOrderKey)) {
    if (!step(walk, h)) ignored.push(h.opId);
  }
  return { ...walk, ignored };
}

/** Headers without a trustType are skipped. */
export function replayTrust(root: TrustRoot, headers: readonly TrustHeader[]): TrustState {
  const { recoveryKey, trusted, ignored } = replayAccess(root, headers);
  return {
    recoveryKey,
    knownSigners: admit(headers.filter((h) => h.trustType !== undefined), root.recoveryKey),
    trusted: [...trusted].sort(),
    ignored,
  };
}

/** A trusted device or the current recovery key may sign relay requests. */
export function isAuthorizedRequestSigner(state: TrustState, key: string): boolean {
  return state.trusted.includes(key) || state.recoveryKey === key;
}
