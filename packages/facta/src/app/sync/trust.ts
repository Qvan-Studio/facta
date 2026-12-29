import { trustFieldsFor, type OpHeader } from "../../core/op/header.ts";
import { isGroupOp, opSigner, type Op, type Structure } from "../../core/op/types.ts";
import { reduceGroup } from "../../core/reduce/reduce-group.ts";
import type { TrustState } from "../../core/trust.ts";

/* Who may sign. Signatures prove a key, not its authority: that comes from the applied group ops. */

/** The key that signed the header (the protocol's `headerSignerKey`; app may use its types only). */
export const signerOf = (header: OpHeader): string => header.signerKey ?? header.deviceId;

/**
 * Held trust headers as ops, for the trust replay only: a header states its type and subject under
 * its signature, before this device has the body. Signatures were checked when it was pulled.
 */
function heldOps(headers: readonly OpHeader[]): readonly Op[] {
  return headers.flatMap((header): readonly Op[] => {
    const { opId, hlc, deviceId, trustType: type, subjectKey: key } = header;
    if (key === undefined) return [];
    const op = { opId, hlc, deviceId, signerKey: signerOf(header), content: null };
    if (type === "device-add") {
      return [{ ...op, structure: { type: "device-add/v1" as const, key, kemPublicKey: "", name: "" } }];
    }
    if (type === "device-remove") return [{ ...op, structure: { type: "device-remove/v1" as const, key } }];
    const rotate = { type: "recovery-rotate/v1" as const, signPublicKey: key, kemPublicKey: "" };
    return type === "recovery-rotate" ? [{ ...op, structure: rotate }] : [];
  });
}

/**
 * The held DeviceAdds alone. A key they add may sign, and the wraps it sends be opened, before this
 * device can open the add's body: that body may be sealed with an epoch only the new key will send.
 */
export const heldAdds = (headers: readonly OpHeader[]): readonly Op[] =>
  heldOps(headers.filter((header) => header.trustType === "device-add"));

/** What the replay says once the held headers count too, against what it says now. */
export interface HeldChanges {
  /** Devices and the recovery key with a say now and none then: wrap nothing to them. */
  readonly leaving: ReadonlySet<string>;
  /** Devices and the recovery key with a say then: an epoch they can open needs no re-key yet. */
  readonly coming: ReadonlySet<string>;
  /** Ops the replay ignores then, the stored ones it accepts now among them. */
  readonly ignored: ReadonlySet<string>;
}

export function heldChanges(headers: readonly OpHeader[], ops: readonly Op[], recoveryKey: string): HeldChanges {
  const members = ({ trusted, recoveryKey: recovery }: TrustState): readonly string[] => [...trusted, recovery];
  const then = reduceGroup([...ops, ...heldOps(headers)], recoveryKey).trust;
  const coming = new Set(members(then));
  const leaving = members(reduceGroup(ops, recoveryKey).trust).filter((key) => !coming.has(key));
  return { leaving: new Set(leaving), coming, ignored: new Set(then.ignored) };
}

/** The signers known after the applied group ops, growing as a run accepts more of them. */
export interface Admission {
  isKnown(key: string): boolean;
  /** Call for every op that will be applied. */
  accept(op: Op): void;
  /** The genesis key may write under another device's id. */
  readonly recoveryKey: string;
  /** Subject of a RecoveryRotate whose signer is known. Grows only, like the known signers. */
  isRotatedIn(key: string): boolean;
}

function admittedKeys(ops: readonly Op[], recoveryKey: string) {
  const known = new Set(reduceGroup(ops, recoveryKey).trust.knownSigners);
  const rotatedIn = ops.flatMap((op) =>
    op.structure.type === "recovery-rotate/v1" && known.has(opSigner(op)) ? [op.structure.signPublicKey] : [],
  );
  return { known, rotatedIn: new Set(rotatedIn) };
}

export function createAdmission(groupOps: readonly Op[], recoveryKey: string, held: readonly OpHeader[] = []): Admission {
  const ops = [...groupOps, ...heldAdds(held)];
  let cache: { readonly known: ReadonlySet<string>; readonly rotatedIn: ReadonlySet<string> } | undefined;
  const signers = () => (cache ??= admittedKeys(ops, recoveryKey));
  return {
    recoveryKey,
    isKnown: (key) => signers().known.has(key),
    isRotatedIn: (key) => signers().rotatedIn.has(key),
    accept(op) {
      if (!isGroupOp(op)) return;
      ops.push(op);
      cache = undefined;
    },
  };
}

/**
 * The relay's rule for who may write under a device id, checked again because the relay is not
 * trusted: a signer other than the author is the genesis key, or signs the device-add that
 * introduces that author, or is a rotated-in recovery key signing a device-remove.
 */
export function mayWriteAs(header: OpHeader, admission: Pick<Admission, "recoveryKey" | "isRotatedIn">): boolean {
  const { deviceId, signerKey } = header;
  if (signerKey === undefined || signerKey === deviceId || signerKey === admission.recoveryKey) return true;
  if (header.trustType === "device-add" && header.subjectKey === deviceId) return true;
  return header.trustType === "device-remove" && admission.isRotatedIn(signerKey);
}

/** The plaintext trust fields must say what the sealed structure says (docs/design.md). */
export function trustFieldsMatch(header: OpHeader, structure: Structure): boolean {
  const fields = trustFieldsFor(structure);
  return header.trustType === fields.trustType && header.subjectKey === fields.subjectKey;
}
