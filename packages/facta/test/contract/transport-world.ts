import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  b64uEncode,
  bodySha256,
  canonicalBytes,
  headerSigningInput,
  type CreateGroupRequest,
  type OpHeader,
  type TrustType,
  type UnsignedOpHeader,
} from "@qvan-studio/facta-protocol";
import { newUuidV7 } from "../../src/core/op/ids.ts";
import { hlcAt } from "../support/ops.ts";

/* A made-up group with real signatures: what a relay checks, without any op behind it. */

export interface Key {
  readonly publicKey: string;
  sign(message: Uint8Array): string;
}

export function makeKey(): Key {
  const seed = ed25519.utils.randomSecretKey();
  return {
    publicKey: b64uEncode(ed25519.getPublicKey(seed)),
    sign: (message) => b64uEncode(ed25519.sign(message, seed)),
  };
}

export interface Parts {
  readonly structure: Uint8Array;
  readonly content: Uint8Array;
}
export interface Sealed extends Parts {
  readonly header: OpHeader;
}

export interface SealedOptions {
  readonly author?: Key;
  readonly signer?: Key;
  readonly trustType?: TrustType;
  readonly subject?: string;
}

export interface World {
  readonly syncGroupId: string;
  readonly device: Key;
  readonly recovery: Key;
  readonly request: CreateGroupRequest; // genesis, device-add (hlc 1), key-epoch (hlc 2)
  readonly baseMs: number;
  /** A signed header at `baseMs + at` with random bodies. */
  sealed(at: number, options?: SealedOptions): Sealed;
}

export function makeWorld(baseMs = Date.UTC(2026, 0, 1)): World {
  const syncGroupId = b64uEncode(randomBytes(16));
  const device = makeKey();
  const recovery = makeKey();
  const sealed = (at: number, options: SealedOptions = {}): Sealed => {
    const { author = device, signer, trustType, subject } = options;
    const parts = { structure: new Uint8Array(randomBytes(32)), content: new Uint8Array(randomBytes(32)) };
    const unsigned: UnsignedOpHeader = {
      v: 1,
      opId: newUuidV7(baseMs + at, randomBytes(10)),
      hlc: hlcAt(baseMs + at),
      deviceId: author.publicKey,
      syncGroupId,
      structureHash: bodySha256(parts.structure),
      contentHash: bodySha256(parts.content),
      ...(trustType === undefined ? {} : { trustType, signerKey: (signer ?? author).publicKey }),
      ...(subject === undefined ? {} : { subjectKey: subject }),
    };
    const signature = (signer ?? author).sign(headerSigningInput(unsigned));
    return { header: { ...unsigned, signature }, ...parts };
  };
  const genesis = { type: "facta-group-genesis" as const, syncGroupId, recoverySignKey: recovery.publicKey, createdAtMs: baseMs };
  const add = sealed(1, { signer: recovery, trustType: "device-add", subject: device.publicKey });
  const epoch = sealed(2, { trustType: "key-epoch" });
  const request = {
    genesis: { ...genesis, signature: recovery.sign(canonicalBytes(genesis)) },
    headers: [add.header, epoch.header],
  };
  return { syncGroupId, device, recovery, request, baseMs, sealed };
}
