import type { GroupGenesis, OpHeader, UnsignedOpHeader } from "@qvan-studio/facta-protocol";
import type { PairingCrypto } from "./pairing.ts";
import type { RequestSigner } from "./transport.ts";

/*
 * The Crypto port: every key, byte format and signature of sync lives behind it
 * (docs/design.md, "Devices and keys"). Secrets never cross it, except the recovery phrase that a
 * caller generates, shows once and hands back to `recovery.open`. All binary values in strings are
 * base64url without padding.
 */

export type PartName = "structure" | "content" | "snapshot-heads"; // the last is #35's

export interface DeviceKeys {
  readonly deviceId: string; // Ed25519 public key
  readonly kemPublicKey: string; // X-Wing public key
}
export interface RecoveryPublicKeys {
  readonly signPublicKey: string;
  readonly kemPublicKey: string;
}
export interface GroupKeys {
  readonly syncGroupId: string;
  readonly recovery: RecoveryPublicKeys;
}

export interface SealInput {
  readonly opId: string;
  readonly part: PartName;
  readonly plaintext: Uint8Array;
  /** For `seal`: a held epoch other than the current one. */
  readonly epochId?: string;
}
export interface OpenInput {
  readonly opId: string;
  readonly part: PartName;
  readonly blob: Uint8Array;
  readonly allowClear?: boolean;
}

export interface SealedOp {
  readonly header: OpHeader;
  readonly structure: Uint8Array;
  readonly content: Uint8Array;
}
/** The protocol's signed group genesis. */
export type GroupGenesisWire = Readonly<GroupGenesis>;
export interface SealedBootstrap {
  readonly genesis: GroupGenesisWire;
  readonly ops: readonly SealedOp[]; // DeviceAdd, KeyEpoch
}

export type CryptoErrorCode =
  | "auth-failed"
  | "unknown-epoch"
  | "malformed"
  | "clear-not-allowed"
  | "no-group"
  | "group-exists"
  | "too-large"
  | "invalid-phrase";

export class CryptoError extends Error {
  readonly code: CryptoErrorCode;
  /** On `unknown-epoch` from `open`: the epoch the part is sealed with. */
  readonly epochId: string | undefined;
  constructor(code: CryptoErrorCode, message: string, epochId?: string) {
    super(message);
    this.name = "CryptoError";
    this.code = code;
    this.epochId = epochId;
  }
}

export interface RecoverySession {
  readonly publicKeys: RecoveryPublicKeys;
  /** Signature by the recovery signing key. */
  sign(message: Uint8Array): string;
  /** Unwraps with the recovery KEM key into this device's key ring. */
  unwrapKey(epochId: string, wrapped: string): Promise<void>;
  /** Wipes the derived seeds (best effort); the session is unusable afterwards. */
  dispose(): void;
}

/** `facta device reset`: a new device signing key, and the old one until the relay has the new one. */
export interface DeviceResetSession {
  readonly oldDeviceId: string;
  readonly next: DeviceKeys; // new signing key, same KEM key
  /** `signerKey` must be `oldDeviceId`. */
  signHeaderAsOld(unsigned: UnsignedOpHeader): OpHeader;
  readonly asOld: RequestSigner;
  /** One key-file write: the new device key, and the old one under `retiring`. Epochs, KEM key and group stay. */
  commit(): Promise<void>;
  /** Deletes the old seed. */
  finish(): Promise<void>;
  /** Wipes the seeds in memory. Changes no file. */
  discard(): void;
}

/** A first device's new keys, in memory until `commit`. */
export interface StagedIdentity {
  readonly device: DeviceKeys;
  readonly group: GroupKeys;
  readonly epochId: string;
  seal(input: SealInput): Uint8Array;
  sealClear(input: SealInput): Uint8Array;
  signHeader(unsigned: UnsignedOpHeader, signer?: RecoverySession): OpHeader;
  signGenesis(genesis: Omit<GroupGenesisWire, "signature">, signer: RecoverySession): GroupGenesisWire;
  wrapKey(epochId: string, recipientKemPublicKey: string): string;
  /** One atomic key-file write. */
  commit(bootstrap: SealedBootstrap): Promise<void>;
  discard(): void;
}

export interface Crypto {
  /** Always present: the key file exists before the adapter loads. */
  device(): DeviceKeys;
  /** Null until recovery keys exist (the init step, or a join). */
  group(): GroupKeys | null;
  /** base64url SHA-256. */
  hash(bytes: Uint8Array): string;

  /** With the current epoch key, or with that of `input.epochId`. */
  seal(input: SealInput): Uint8Array;
  /** Padded but not encrypted: for the parts of a KeyEpoch op only. */
  sealClear(input: SealInput): Uint8Array;
  open(input: OpenInput): Uint8Array;
  /** The epoch a part is sealed with, as its blob says; null for a clear part or anything else. */
  sealedEpoch(blob: Uint8Array): string | null;

  /** With the device key, or the recovery key when `signer` is given. */
  signHeader(unsigned: UnsignedOpHeader, signer?: RecoverySession): OpHeader;
  /** The signature only, not whether the signer is trusted. */
  verifyHeader(header: OpHeader): boolean;
  /** With the device key (requests, grants). */
  sign(message: Uint8Array): string;
  verify(signature: string, message: Uint8Array, publicKey: string): boolean;

  epochIds(): readonly string[];
  currentEpochId(): string | null;
  createEpoch(): Promise<string>;
  /** Takes an epoch's key out of the key file, for one no op will ever name. Nothing for one not held;
   *  refuses the current epoch. */
  discardEpoch(epochId: string): Promise<void>;
  setCurrentEpoch(epochId: string): Promise<void>;
  wrapKey(epochId: string, recipientKemPublicKey: string): string;
  /** With this device's KEM key. */
  unwrapKey(epochId: string, wrapped: string): Promise<void>;

  // The device key and syncGroupId come from the key file; no method creates them.
  /** Throws `group-exists` when recovery keys exist. */
  beginIdentity(input: { readonly recovery: RecoveryPublicKeys }): StagedIdentity;
  /** The joiner side (#36); replaces syncGroupId. */
  adoptGroup(group: GroupKeys, currentEpochId: string): Promise<void>;
  /** Read by #32. */
  pendingBootstrap(): SealedBootstrap | null;
  /** Called by #32 after registration. */
  clearBootstrap(): Promise<void>;
  /**
   * The joiner side (#36): drops the recovery keys, epochs and bootstrap of an identity no relay
   * has seen; the device keys stay. No-op without recovery keys; throws `group-exists` once
   * registered.
   */
  abandonUnregisteredGroup(): Promise<void>;
  readonly pairing: PairingCrypto;

  /** Changes no file until `commit`. Throws while one is pending. */
  beginDeviceReset(): DeviceResetSession;
  /** The reset a crash left, read from the key file; its `commit` does nothing. */
  pendingDeviceReset(): DeviceResetSession | null;

  readonly recovery: {
    generatePhrase(): string;
    isValidPhrase(phrase: string): boolean;
    /** Throws `CryptoError("invalid-phrase")`. */
    open(phrase: string): RecoverySession;
  };
}
