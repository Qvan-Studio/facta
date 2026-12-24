import {
  b64u,
  b64uDecode,
  b64uEncode,
  GroupGenesisSchema,
  OpHeaderSchema,
  publicKey,
  syncGroupId,
  timestampMs,
  uuidV7,
} from "@qvan-studio/facta-protocol";
import { z } from "zod";
import type { RecoveryPublicKeys, SealedBootstrap } from "../../core/ports/crypto.ts";
import { ed25519Keygen, SEED_BYTES, XWING_PUBLIC_KEY_BYTES, xwingKeygen } from "./primitives.ts";

/*
 * The content of keys/device.json. #20 writes the first version (format, version, device,
 * group.syncGroupId); every other field may be absent. Objects are loose: unknown keys are kept.
 */

const seed = b64u(SEED_BYTES);
const kemPublicKey = b64u(XWING_PUBLIC_KEY_BYTES);
const blob = z.string().refine((text) => b64uDecode(text) !== undefined, "not base64url");

const KeyDocumentSchema = z.looseObject({
  format: z.literal("facta-keys"),
  version: z.number().int().min(1),
  device: z.looseObject({
    deviceId: publicKey,
    signSeed: seed,
    kemSeed: seed.optional(),
    kemPublicKey: kemPublicKey.optional(),
    createdAtMs: timestampMs,
  }),
  /** The old device key of a reset the relay does not know yet. */
  retiring: z.looseObject({ deviceId: publicKey, signSeed: seed }).nullish(),
  group: z.looseObject({
    syncGroupId,
    recovery: z.looseObject({ signPublicKey: publicKey, kemPublicKey }).nullish(),
  }),
  epochs: z.array(z.looseObject({ epochId: uuidV7, key: seed, addedAtMs: timestampMs })).nullish(),
  currentEpochId: uuidV7.nullish(),
  bootstrap: z
    .looseObject({
      genesis: GroupGenesisSchema,
      ops: z.array(z.looseObject({ header: OpHeaderSchema, structure: blob, content: blob })),
    })
    .nullish(),
});

export type KeyDocument = z.infer<typeof KeyDocumentSchema>;

export interface KemKey {
  readonly seed: Uint8Array;
  readonly publicKey: string;
}

export interface KeyState {
  readonly deviceId: string;
  readonly signSeed: Uint8Array;
  /** Null until the adapter's first load has added it. */
  readonly kem: KemKey | null;
  readonly retiring: { readonly deviceId: string; readonly signSeed: Uint8Array } | null;
  readonly syncGroupId: string;
  readonly recovery: RecoveryPublicKeys | null;
  readonly epochs: ReadonlyMap<string, Uint8Array>;
  readonly currentEpochId: string | null;
  readonly bootstrap: SealedBootstrap | null;
}

const bytes = (text: string): Uint8Array => b64uDecode(text) as Uint8Array; // checked by the schema

export function encodeBootstrap({ genesis, ops }: SealedBootstrap): NonNullable<KeyDocument["bootstrap"]> {
  return {
    genesis: { ...genesis },
    ops: ops.map((op) => ({
      header: op.header,
      structure: b64uEncode(op.structure),
      content: b64uEncode(op.content),
    })),
  };
}

function decodeBootstrap(stored: KeyDocument["bootstrap"]): SealedBootstrap | null {
  if (stored === null || stored === undefined) return null;
  return {
    genesis: stored.genesis,
    ops: stored.ops.map((op) => ({ header: op.header, structure: bytes(op.structure), content: bytes(op.content) })),
  };
}

/** The KEM key as stored, checked against its seed; undefined when the two do not agree. */
function kemOf({ kemSeed, kemPublicKey: stored }: KeyDocument["device"]): KemKey | null | undefined {
  if (kemSeed === undefined && stored === undefined) return null;
  if (kemSeed === undefined || stored === undefined) return undefined;
  const secret = bytes(kemSeed);
  return b64uEncode(xwingKeygen(secret).publicKey) === stored ? { seed: secret, publicKey: stored } : undefined;
}

const idOf = (signSeed: Uint8Array): string => b64uEncode(ed25519Keygen(signSeed).publicKey);

/** Undefined when the seed does not give the id beside it. */
function retiringOf(stored: KeyDocument["retiring"]): KeyState["retiring"] | undefined {
  if (stored === null || stored === undefined) return null;
  const signSeed = bytes(stored.signSeed);
  return idOf(signSeed) === stored.deviceId ? { deviceId: stored.deviceId, signSeed } : undefined;
}

function stateOf(doc: KeyDocument): KeyState | undefined {
  const { device, group } = doc;
  const signSeed = bytes(device.signSeed);
  const kem = kemOf(device);
  const epochs = new Map((doc.epochs ?? []).map((epoch) => [epoch.epochId, bytes(epoch.key)]));
  const currentEpochId = doc.currentEpochId ?? null;
  const retiring = retiringOf(doc.retiring);
  if (idOf(signSeed) !== device.deviceId || kem === undefined || retiring === undefined) return undefined;
  if (currentEpochId !== null && !epochs.has(currentEpochId)) return undefined;
  const recovery = group.recovery ?? null;
  return {
    deviceId: device.deviceId,
    signSeed,
    kem,
    retiring,
    syncGroupId: group.syncGroupId,
    recovery: recovery && { signPublicKey: recovery.signPublicKey, kemPublicKey: recovery.kemPublicKey },
    epochs,
    currentEpochId,
    bootstrap: decodeBootstrap(doc.bootstrap),
  };
}

/** Undefined when `json` is not a consistent key file. `doc` is `json` itself, so nothing is lost. */
export function parseKeyDocument(json: unknown): { doc: KeyDocument; state: KeyState } | undefined {
  if (!KeyDocumentSchema.safeParse(json).success) return undefined;
  const doc = json as KeyDocument;
  const state = stateOf(doc);
  return state === undefined ? undefined : { doc, state };
}
