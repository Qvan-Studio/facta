/*
 * Byte encodings shared by every wire format (see README, "Decided encodings").
 * Binary data is base64url without padding, decoded strictly: one byte string has exactly one
 * text form, so two verifiers can never disagree about what was signed.
 */

const B64U_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64U_INDEX: ReadonlyMap<string, number> = new Map([...B64U_ALPHABET].map((c, i) => [c, i]));

const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CROCKFORD_LOOKALIKES: Readonly<Record<string, string>> = { O: "0", I: "1", L: "1" };

const encoder = new TextEncoder();

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) throw new Error("fromHex: malformed hex");
  return Uint8Array.from({ length: hex.length / 2 }, (_, i) => Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16));
}

/** base64url, no padding. */
export function b64uEncode(bytes: Uint8Array): string {
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      out += B64U_ALPHABET[(acc >> bits) & 63];
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += B64U_ALPHABET[(acc << (6 - bits)) & 63];
  return out;
}

/** Strict base64url decode: undefined for `=`, characters outside the alphabet, an impossible
 *  length (1 mod 4) or non-zero trailing bits. */
export function b64uDecode(text: string): Uint8Array | undefined {
  if (text.length % 4 === 1) return undefined;
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const char of text) {
    const value = B64U_INDEX.get(char);
    if (value === undefined) return undefined;
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
    acc &= (1 << bits) - 1;
  }
  return acc === 0 ? Uint8Array.from(out) : undefined;
}

/** Crockford base32 of 16 bytes as a 128-bit big-endian number: 26 uppercase characters, the
 *  first one at most `7` (the ULID layout). */
export function crockford32Encode(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  const length = Math.ceil((bytes.length * 8) / 5);
  let out = "";
  for (let i = 0; i < length; i++) {
    out = CROCKFORD_ALPHABET[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

/** Uppercase, drop `-` and spaces, map `O` to `0` and `I`/`L` to `1`. */
export function normalizeCrockford32(input: string): string {
  return [...input.toUpperCase().replace(/[-\s]/g, "")].map((c) => CROCKFORD_LOOKALIKES[c] ?? c).join("");
}
