import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { b64uEncode } from "@qvan-studio/facta-protocol";
import { CryptoError } from "../../../src/core/ports/crypto.ts";

/** The CryptoError code `fn` throws; anything else is rethrown, so a TypeError never passes. */
export function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof CryptoError) return error.code;
    throw error;
  }
  return "did not throw";
}

export async function codeOfAsync(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CryptoError) return error.code;
    throw error;
  }
  return "did not throw";
}

export function flipped(bytes: Uint8Array, index: number): Uint8Array {
  const copy = Uint8Array.from(bytes);
  copy[index] = (copy[index] ?? 0) ^ 0x01;
  return copy;
}

/** BIP-39 entropy of all zero bits: public test data, never a real phrase. */
export const TEST_PHRASE = `${"abandon ".repeat(23)}art`;

export const homeDir = async (make: () => Promise<string>): Promise<string> => join(await make(), "h");

export const keyFilePath = (home: string): string => join(home, "keys", "device.json");

export const readKeys = async (home: string): Promise<Record<string, any>> =>
  JSON.parse(await readFile(keyFilePath(home), "utf8")) as Record<string, any>;

/** A key file in the shape #20 writes, from a made-up seed. */
export async function writeKeys(home: string, seed: Uint8Array, extra: object = {}): Promise<void> {
  await mkdir(join(home, "keys"), { recursive: true, mode: 0o700 });
  const file = {
    format: "facta-keys",
    version: 1,
    device: { deviceId: b64uEncode(ed25519.getPublicKey(seed)), signSeed: b64uEncode(seed), createdAtMs: 1000 },
    group: { syncGroupId: b64uEncode(new Uint8Array(16).fill(0x07)) },
    ...extra,
  };
  await writeFile(keyFilePath(home), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
}
