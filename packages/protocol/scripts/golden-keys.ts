import { ed25519 } from "@noble/curves/ed25519.js";
import { b64uEncode, toHex } from "../src/encoding.ts";

/* Fixed low-entropy seeds: obviously fake, public on purpose. Never use these outside tests. */
export const SEED_BYTES = {
  deviceA: 0x01,
  deviceB: 0x02,
  deviceC: 0x03,
  recovery: 0x0f,
  recovery2: 0x10,
} as const;
export type KeyName = keyof typeof SEED_BYTES;
export const KEY_NAMES = Object.keys(SEED_BYTES) as KeyName[];

export interface GoldenKey {
  readonly seedHex: string;
  readonly publicKey: string;
}

function seedOf(name: KeyName): Uint8Array {
  return new Uint8Array(32).fill(SEED_BYTES[name]);
}

export function goldenKeys(): Record<KeyName, GoldenKey> {
  const entries = KEY_NAMES.map((name) => {
    const seed = seedOf(name);
    return [name, { seedHex: toHex(seed), publicKey: b64uEncode(ed25519.keygen(seed).publicKey) }] as const;
  });
  return Object.fromEntries(entries) as Record<KeyName, GoldenKey>;
}

export function signWith(name: KeyName, message: Uint8Array): string {
  return b64uEncode(ed25519.sign(message, ed25519.keygen(seedOf(name)).secretKey));
}
