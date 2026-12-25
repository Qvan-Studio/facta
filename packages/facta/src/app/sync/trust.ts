import { trustFieldsFor, type OpHeader } from "../../core/op/header.ts";
import { isGroupOp, type Op, type Structure } from "../../core/op/types.ts";
import { reduceGroup } from "../../core/reduce/reduce-group.ts";

/* Who may sign. Signatures prove a key, not its authority: that comes from the applied group ops. */

/** The key that signed the header (the protocol's `headerSignerKey`; app may use its types only). */
export const signerOf = (header: OpHeader): string => header.signerKey ?? header.deviceId;

/** The signers known after the applied group ops, growing as a run accepts more of them. */
export interface Admission {
  isKnown(key: string): boolean;
  /** Call for every op that will be applied. */
  accept(op: Op): void;
  /** The current recovery key may write under another device's id. */
  readonly recoveryKey: string;
}

export function createAdmission(groupOps: readonly Op[], recoveryKey: string): Admission {
  const ops = [...groupOps];
  let known: ReadonlySet<string> | undefined;
  const signers = (): ReadonlySet<string> => (known ??= new Set(reduceGroup(ops, recoveryKey).trust.knownSigners));
  return {
    recoveryKey,
    isKnown: (key) => signers().has(key),
    accept(op) {
      if (!isGroupOp(op)) return;
      ops.push(op);
      known = undefined;
    },
  };
}

/**
 * The relay's rule for who may write under a device id, checked again because the relay is not
 * trusted: a signer other than the author is the recovery key, or signs the device-add that
 * introduces that author.
 */
export function mayWriteAs(header: OpHeader, recoveryKey: string): boolean {
  const { deviceId, signerKey } = header;
  if (signerKey === undefined || signerKey === deviceId || signerKey === recoveryKey) return true;
  return header.trustType === "device-add" && header.subjectKey === deviceId;
}

/** The plaintext trust fields must say what the sealed structure says (docs/design.md). */
export function trustFieldsMatch(header: OpHeader, structure: Structure): boolean {
  const fields = trustFieldsFor(structure);
  return header.trustType === fields.trustType && header.subjectKey === fields.subjectKey;
}
