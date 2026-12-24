import { trustFieldsFor, type OpHeader } from "../../core/op/header.ts";
import { isGroupOp, opSigner, type Op, type Structure } from "../../core/op/types.ts";
import { reduceGroup } from "../../core/reduce/reduce-group.ts";

/* Who may sign. Signatures prove a key, not its authority: that comes from the applied group ops. */

/** The key that signed the header (the protocol's `headerSignerKey`; app may use its types only). */
export const signerOf = (header: OpHeader): string => header.signerKey ?? header.deviceId;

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

export function createAdmission(groupOps: readonly Op[], recoveryKey: string): Admission {
  const ops = [...groupOps];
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
