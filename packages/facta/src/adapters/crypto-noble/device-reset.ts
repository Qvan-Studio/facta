import { b64uEncode, type OpHeader, type UnsignedOpHeader } from "@qvan-studio/facta-protocol";
import { CryptoError, type Crypto, type DeviceKeys, type DeviceResetSession } from "../../core/ports/crypto.ts";
import type { LoadedKeys } from "./key-file.ts";
import type { KeyRing } from "./key-ring.ts";
import type { KeyDocument } from "./key-schema.ts";
import { ed25519Keygen, randomBytes, SEED_BYTES, wipe } from "./primitives.ts";
import { signHeader, signWithDevice, type DeviceSigner } from "./sign.ts";

/*
 * `facta device reset` in the key file: a new device signing key, and the old one kept under
 * `retiring` until the relay has the DeviceAdd it signed. KEM key, epochs and group stay.
 */

interface Keys {
  readonly old: DeviceSigner;
  readonly next: DeviceKeys;
  /** Writes the new key; nothing for a reset read back from the file. */
  readonly commit: () => void;
  /** Wipes what this session holds itself. */
  readonly wipeOwn: () => void;
}

/** The new key in `device` and the old one under `retiring`, in the file as it is now. */
function swapped({ doc, state }: LoadedKeys, oldDeviceId: string, next: DeviceSigner, nowMs: number): KeyDocument {
  if (state.deviceId !== oldDeviceId || state.retiring !== null) {
    throw new CryptoError("malformed", "the device key changed meanwhile");
  }
  const signSeed = b64uEncode(next.signSeed);
  return {
    ...doc,
    device: { ...doc.device, deviceId: next.deviceId, signSeed, createdAtMs: nowMs },
    retiring: { deviceId: oldDeviceId, signSeed: doc.device.signSeed },
  };
}

function forget(ring: KeyRing, oldDeviceId: string): void {
  ring.update(({ doc, state }) => {
    if (state.retiring?.deviceId !== oldDeviceId) return null;
    const { retiring: _, ...rest } = doc;
    return rest as typeof doc;
  });
}

function sessionOf(ring: KeyRing, { old, next, commit, wipeOwn }: Keys): DeviceResetSession {
  let discarded = false;
  const use = (): DeviceSigner => {
    if (discarded) throw new Error("the reset session is discarded");
    return old;
  };
  return {
    oldDeviceId: old.deviceId,
    next,
    signHeaderAsOld(unsigned: UnsignedOpHeader): OpHeader {
      if (unsigned.signerKey !== old.deviceId) throw new CryptoError("malformed", "signerKey does not name the old key");
      return signHeader(unsigned, use());
    },
    asOld: { publicKey: old.deviceId, sign: (message) => signWithDevice(use(), message) },
    async commit() {
      use();
      commit();
    },
    async finish() {
      forget(ring, old.deviceId);
    },
    discard() {
      discarded = true;
      wipeOwn();
    },
  };
}

type Reset = Pick<Crypto, "beginDeviceReset" | "pendingDeviceReset">;

export function deviceResetOps(ring: KeyRing, now: () => number): Reset {
  return {
    beginDeviceReset() {
      const { deviceId, signSeed, kem, retiring } = ring.state();
      if (retiring !== null) throw new CryptoError("malformed", "a device reset is pending");
      const seed = randomBytes(SEED_BYTES);
      const fresh = { deviceId: b64uEncode(ed25519Keygen(seed).publicKey), signSeed: seed };
      const old = { deviceId, signSeed: Uint8Array.from(signSeed) };
      return sessionOf(ring, {
        old,
        next: { deviceId: fresh.deviceId, kemPublicKey: kem.publicKey },
        commit: () => ring.update((current) => swapped(current, deviceId, fresh, now())),
        wipeOwn: () => wipe(seed, old.signSeed),
      });
    },
    pendingDeviceReset() {
      const { deviceId, kem, retiring } = ring.state();
      if (retiring === null) return null;
      const old = { deviceId: retiring.deviceId, signSeed: Uint8Array.from(retiring.signSeed) };
      return sessionOf(ring, {
        old,
        next: { deviceId, kemPublicKey: kem.publicKey },
        commit: () => undefined,
        wipeOwn: () => wipe(old.signSeed),
      });
    },
  };
}
