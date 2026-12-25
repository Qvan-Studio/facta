/*
 * Test signing: golden seeds (obviously fake) sign requests, headers and genesis objects. The
 * relay itself never signs; this is the client's half, for tests only.
 */
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  authHeaders,
  b64uEncode,
  bodySha256,
  canonicalBytes,
  headerSigningInput,
  requestSigningInput,
  type GroupGenesis,
  type OpHeader,
  type TrustType,
  type UnsignedOpHeader,
} from "@qvan-studio/facta-protocol";
import { goldenSeed, type GoldenKeyName } from "@qvan-studio/facta-protocol/testing";

export interface TestKey {
  readonly publicKey: string;
  sign(bytes: Uint8Array): string;
}

export function keyFromSeed(seed: Uint8Array): TestKey {
  return {
    publicKey: b64uEncode(ed25519.getPublicKey(seed)),
    sign: (bytes) => b64uEncode(ed25519.sign(bytes, seed)),
  };
}

export const testKey = (name: GoldenKeyName): TestKey => keyFromSeed(goldenSeed(name));

export interface SignOptions {
  readonly method: string;
  readonly path: string;
  readonly body: Uint8Array;
  readonly timestamp: number;
  readonly nonce?: string;
}

export function signRequest(key: TestKey, opts: SignOptions): Record<string, string> {
  const fields = {
    method: opts.method,
    path: opts.path,
    bodySha256: bodySha256(opts.body),
    timestamp: opts.timestamp,
    nonce: opts.nonce ?? b64uEncode(randomBytes(16)),
  };
  const signature = key.sign(requestSigningInput(fields));
  return authHeaders({ ...fields, signer: key.publicKey, signature });
}

/** A made-up UUIDv7 for op number `n`. */
export const opId = (n: number): string => `01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

export const hlcAt = (ms: number, counter = 0): string =>
  `${ms.toString(36).padStart(9, "0")}-${counter.toString(36).padStart(4, "0")}`;

/** A made-up 16-byte sync group id. */
export const groupId = (fill: number): string => b64uEncode(new Uint8Array(16).fill(fill));

export interface HeaderSpec {
  readonly group: string;
  readonly n: number; // op number
  readonly author: TestKey;
  readonly hlc?: string;
  readonly structure?: Uint8Array;
  readonly content?: Uint8Array;
  readonly trustType?: TrustType;
  readonly subject?: string;
  /** Trust ops only; defaults to the author. */
  readonly signer?: TestKey;
}

export function makeHeader(spec: HeaderSpec): OpHeader {
  const signer = spec.signer ?? spec.author;
  const unsigned: UnsignedOpHeader = {
    v: 1,
    opId: opId(spec.n),
    hlc: spec.hlc ?? hlcAt(1_000_000 + spec.n),
    deviceId: spec.author.publicKey,
    syncGroupId: spec.group,
    structureHash: bodySha256(spec.structure ?? new Uint8Array([spec.n & 255, 1])),
    contentHash: bodySha256(spec.content ?? new Uint8Array([spec.n & 255, 2])),
    ...(spec.trustType === undefined ? {} : { trustType: spec.trustType, signerKey: signer.publicKey }),
    ...(spec.subject === undefined ? {} : { subjectKey: spec.subject }),
  };
  return { ...unsigned, signature: signer.sign(headerSigningInput(unsigned)) };
}

export function makeGenesis(group: string, recovery: TestKey): GroupGenesis {
  const unsigned = {
    type: "facta-group-genesis" as const,
    syncGroupId: group,
    recoverySignKey: recovery.publicKey,
    createdAtMs: 1_000,
  };
  return { ...unsigned, signature: recovery.sign(canonicalBytes(unsigned)) };
}
