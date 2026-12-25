import { b64uEncode } from "@qvan-studio/facta-protocol";
import { keyFileStamp, readKeyFile, updateKeyFile, type LoadedKeys } from "./key-file.ts";
import type { KemKey, KeyDocument, KeyState } from "./key-schema.ts";
import { randomBytes, SEED_BYTES, xwingKeygen } from "./primitives.ts";

/*
 * The keys in memory. The file is looked at again at most once a second, so the daemon follows a
 * CLI command that changed them. The second is counted on the monotonic clock: a system clock that
 * steps back must not stop the looking.
 */

const RECHECK_MS = 1000;

export type ReadyState = KeyState & { readonly kem: KemKey };

export interface KeyRing {
  state(): ReadyState;
  /** Applies `change` to the file as it is now; null writes nothing. */
  update(change: (current: LoadedKeys) => KeyDocument | null): void;
}

function withKemKey({ doc, state }: LoadedKeys): KeyDocument | null {
  if (state.kem !== null) return null;
  const seed = randomBytes(SEED_BYTES);
  const device = { ...doc.device, kemSeed: b64uEncode(seed), kemPublicKey: b64uEncode(xwingKeygen(seed).publicKey) };
  return { ...doc, device };
}

/** Reads the file, adding the device KEM key if it has none. */
function load(factaHome: string): LoadedKeys {
  const found = readKeyFile(factaHome);
  return found.state.kem === null ? updateKeyFile(factaHome, withKemKey) : found;
}

export function createKeyRing(factaHome: string): KeyRing {
  let loaded = load(factaHome);
  let checkedAt = performance.now();
  return {
    state() {
      const time = performance.now();
      if (time - checkedAt >= RECHECK_MS) {
        checkedAt = time;
        if (keyFileStamp(factaHome) !== loaded.stamp) loaded = load(factaHome);
      }
      return loaded.state as ReadyState; // `load` adds the KEM key
    },
    update(change) {
      loaded = updateKeyFile(factaHome, change);
    },
  };
}
