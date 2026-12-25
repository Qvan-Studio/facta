import { describe, expect, it } from "vitest";
import { MAX_PART_PLAINTEXT_BYTES, pad, unpad } from "../../../src/adapters/crypto-noble/padding.ts";
import { codeOf } from "./support.ts";

const filled = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i % 251) + 1);

describe("padding", () => {
  it.each([0, 1, 251, 252, 253, 1000, MAX_PART_PLAINTEXT_BYTES])("round-trips %i bytes", (n) => {
    const padded = pad(filled(n));
    expect(padded.length % 256).toBe(0);
    expect(padded.length).toBe(Math.ceil((n + 4) / 256) * 256);
    expect(unpad(padded)).toEqual(filled(n));
  });

  it("writes the length big-endian before the plaintext", () => {
    expect([...pad(filled(258)).subarray(0, 6)]).toEqual([0, 0, 1, 2, 1, 2]);
  });

  it("refuses more than the maximum", () => {
    expect(codeOf(() => pad(new Uint8Array(MAX_PART_PLAINTEXT_BYTES + 1)))).toBe("too-large");
  });

  it("rejects a non-zero padding byte", () => {
    const padded = pad(filled(10));
    padded[padded.length - 1] = 1;
    expect(codeOf(() => unpad(padded))).toBe("malformed");
  });

  it.each([253, 256, 0xffffffff])("rejects a length of %i in a 256-byte block", (length) => {
    const block = new Uint8Array(256);
    new DataView(block.buffer).setUint32(0, length);
    expect(codeOf(() => unpad(block))).toBe("malformed");
  });

  it.each([0, 4, 255, 257])("rejects a buffer of %i bytes", (n) => {
    expect(codeOf(() => unpad(new Uint8Array(n)))).toBe("malformed");
  });
});
