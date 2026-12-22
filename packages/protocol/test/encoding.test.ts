import { describe, expect, it } from "vitest";
import {
  b64uDecode,
  b64uEncode,
  crockford32Encode,
  fromHex,
  normalizeCrockford32,
  toHex,
  utf8,
} from "../src/encoding.ts";

describe("base64url", () => {
  it("round-trips bytes of every length 0..40", () => {
    for (let n = 0; n <= 40; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff);
      expect(b64uDecode(b64uEncode(bytes))).toEqual(bytes);
    }
  });

  it("encodes without padding and with the URL alphabet", () => {
    expect(b64uEncode(Uint8Array.from([0xfb, 0xff]))).toBe("-_8");
    expect(b64uEncode(Uint8Array.from([0x66, 0x6f, 0x6f, 0x62]))).toBe("Zm9vYg");
  });

  it("rejects padding, the standard alphabet and foreign characters", () => {
    for (const bad of ["Zm9vYg==", "+_8", "-/8", "Zm 9v", "Zm9v\n", "é"]) {
      expect(b64uDecode(bad), bad).toBeUndefined();
    }
  });

  it("rejects non-zero trailing bits and impossible lengths", () => {
    expect(b64uDecode("AA")).toEqual(Uint8Array.from([0]));
    expect(b64uDecode("AB")).toBeUndefined();
    expect(b64uDecode("A")).toBeUndefined();
    expect(b64uDecode("AAAAA")).toBeUndefined();
    expect(b64uDecode("AAA")).toEqual(Uint8Array.from([0, 0]));
    expect(b64uDecode("AAB")).toBeUndefined();
  });

  it("decodes the empty string to no bytes", () => {
    expect(b64uDecode("")).toEqual(new Uint8Array(0));
  });
});

describe("hex and utf8", () => {
  it("round-trips hex and rejects malformed hex", () => {
    expect(toHex(Uint8Array.from([0, 15, 255]))).toBe("000fff");
    expect(fromHex("000fff")).toEqual(Uint8Array.from([0, 15, 255]));
    expect(() => fromHex("abc")).toThrow();
    expect(() => fromHex("zz")).toThrow();
  });

  it("encodes utf8", () => {
    expect(utf8("é€")).toEqual(Uint8Array.from([0xc3, 0xa9, 0xe2, 0x82, 0xac]));
  });
});

describe("Crockford base32", () => {
  it("encodes 16 bytes to 26 uppercase characters in the Crockford alphabet", () => {
    expect(crockford32Encode(new Uint8Array(16))).toBe("0".repeat(26));
    expect(crockford32Encode(new Uint8Array(16).fill(0xff))).toBe("7" + "Z".repeat(25));
    expect(crockford32Encode(Uint8Array.from({ length: 16 }, (_, i) => i))).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("normalizes case, separators and look-alike letters", () => {
    expect(normalizeCrockford32("abcd-efgh")).toBe("ABCDEFGH");
    expect(normalizeCrockford32("o0 iIlL1")).toBe("00" + "1111" + "1");
    expect(normalizeCrockford32("A B-C")).toBe("ABC");
  });
});
