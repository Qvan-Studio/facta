import { b64uDecode, b64uEncode, utf8 } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { aeadDecrypt, hkdfSha256, xwingDecap, xwingKeygen } from "../../../src/adapters/crypto-noble/primitives.ts";
import { unwrapEpochKey, wrapEpochKey } from "../../../src/adapters/crypto-noble/wrap.ts";
import { codeOf, flipped } from "./support.ts";

const EPOCH = "01900000-0000-7000-8000-0000000000e1";
const KEY = new Uint8Array(32).fill(0x22);
const mine = xwingKeygen(new Uint8Array(32).fill(0x01));
const theirs = xwingKeygen(new Uint8Array(32).fill(0x02));
const wrapped = wrapEpochKey(EPOCH, KEY, mine.publicKey);
const bytes = b64uDecode(wrapped) as Uint8Array;

describe("wrapped epoch keys", () => {
  it("round-trips with the recipient's key", () => {
    expect(unwrapEpochKey(EPOCH, wrapped, mine.secretKey)).toEqual(KEY);
  });

  it("is 0x01, the X-Wing ciphertext, the nonce and the box", () => {
    expect(bytes.length).toBe(1193);
    const sharedSecret = xwingDecap(bytes.subarray(1, 1121), mine.secretKey);
    const k = hkdfSha256(sharedSecret, undefined, utf8("facta/wrap/v1"), 32);
    const box = bytes.subarray(1145);
    const aad = utf8(`facta/wrap/v1:${EPOCH}`);
    expect(aeadDecrypt(k, bytes.subarray(1121, 1145), aad, box)).toEqual(KEY);
  });

  it("fails for another device's key", () => {
    expect(codeOf(() => unwrapEpochKey(EPOCH, wrapped, theirs.secretKey))).toBe("auth-failed");
  });

  it("fails for another epoch id", () => {
    const other = "01900000-0000-7000-8000-0000000000e2";
    expect(codeOf(() => unwrapEpochKey(other, wrapped, mine.secretKey))).toBe("auth-failed");
  });

  // Version, ML-KEM ciphertext, X25519 ciphertext, nonce, box and tag.
  it.each([0, 1, 700, 1089, 1120, 1121, 1144, 1145, 1176, 1192])("fails when byte %i is changed", (index) => {
    const tampered = b64uEncode(flipped(bytes, index));
    expect(codeOf(() => unwrapEpochKey(EPOCH, tampered, mine.secretKey))).toBe("auth-failed");
  });

  it.each(["", "not base64url!", b64uEncode(new Uint8Array(1192))])("calls %j malformed", (input) => {
    expect(codeOf(() => unwrapEpochKey(EPOCH, input, mine.secretKey))).toBe("malformed");
  });

  it("refuses a recipient key that is not an X-Wing public key", () => {
    expect(codeOf(() => wrapEpochKey(EPOCH, KEY, new Uint8Array(32)))).toBe("malformed");
  });
});
