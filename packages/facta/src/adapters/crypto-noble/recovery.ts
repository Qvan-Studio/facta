import { b64uEncode, utf8 } from "@qvan-studio/facta-protocol";
import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { CryptoError, type RecoveryPublicKeys, type RecoverySession } from "../../core/ports/crypto.ts";
import { ed25519Keygen, ed25519Sign, hkdfSha256, mnemonicSeed, SEED_BYTES, wipe, xwingKeygen } from "./primitives.ts";

/*
 * The recovery phrase and the keys it derives. The labels are wire decisions: changing one makes
 * every existing phrase derive different keys. Nothing here stores or logs the phrase.
 */

const ENTROPY_BITS = 256; // 24 words
const PHRASE_WORDS = 24;
const SIGN_LABEL = "facta/recovery/sign/v1";
const KEM_LABEL = "facta/recovery/kem/v1";

export interface RecoveryKeys {
  readonly publicKeys: RecoveryPublicKeys;
  readonly signSeed: Uint8Array;
  readonly kemSeed: Uint8Array;
}

export const generatePhrase = (): string => generateMnemonic(wordlist, ENTROPY_BITS);

function normalizePhrase(phrase: string): string {
  return phrase.normalize("NFKD").toLowerCase().trim().replace(/\s+/g, " ");
}

export function isValidPhrase(phrase: string): boolean {
  const normalized = normalizePhrase(phrase);
  return normalized.split(" ").length === PHRASE_WORDS && validateMnemonic(normalized, wordlist);
}

export function deriveRecoveryKeys(phrase: string): RecoveryKeys {
  if (!isValidPhrase(phrase)) throw new CryptoError("invalid-phrase", "not a valid 24-word recovery phrase");
  const seed = mnemonicSeed(normalizePhrase(phrase));
  const signSeed = hkdfSha256(seed, undefined, utf8(SIGN_LABEL), SEED_BYTES);
  const kemSeed = hkdfSha256(seed, undefined, utf8(KEM_LABEL), SEED_BYTES);
  wipe(seed);
  const kem = xwingKeygen(kemSeed);
  wipe(kem.secretKey); // a copy of the seed (Ed25519's secretKey is the seed itself: not wiped)
  const publicKeys = {
    signPublicKey: b64uEncode(ed25519Keygen(signSeed).publicKey),
    kemPublicKey: b64uEncode(kem.publicKey),
  };
  return { publicKeys, signSeed, kemSeed };
}

/** Takes ownership of `keys`: `dispose` wipes its seeds. */
export function createRecoverySession(
  keys: RecoveryKeys,
  unwrapInto: (epochId: string, wrapped: string, kemSeed: Uint8Array) => void,
): RecoverySession {
  let disposed = false;
  const use = <T>(value: T): T => {
    if (disposed) throw new Error("the recovery session is disposed");
    return value;
  };
  return {
    publicKeys: keys.publicKeys,
    sign: (message) => b64uEncode(ed25519Sign(message, use(keys.signSeed))),
    unwrapKey: async (epochId, wrapped) => unwrapInto(epochId, wrapped, use(keys.kemSeed)),
    dispose: () => {
      disposed = true;
      wipe(keys.signSeed, keys.kemSeed);
    },
  };
}
