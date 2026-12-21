import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isUuidV7, newUuidV7 } from "../../../src/core/op/ids.ts";

const MS = 0x017f22e279b0;
const BYTES = Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

describe("newUuidV7", () => {
  // Worked by hand (RFC 9562 section 5.7):
  //   bytes 0-5   01 7f 22 e2 79 b0            -> 017f22e2-79b0
  //   byte 6      0x70 | (0x00 & 0x0f) = 0x70, byte 7 = 0x01 -> 7001
  //   byte 8      0x80 | (0x02 & 0x3f) = 0x82, byte 9 = 0x03 -> 8203
  //   bytes 10-15 04 05 06 07 08 09            -> 040506070809
  it("matches a hand-computed vector", () => {
    expect(newUuidV7(MS, BYTES)).toBe("017f22e2-79b0-7001-8203-040506070809");
  });

  it("masks the random bits that share a byte with the version and variant", () => {
    // random[0] = 0xff -> byte 6 = 0x7f; random[2] = 0xff -> byte 8 = 0xbf
    const id = newUuidV7(0, Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0, 0]));
    expect(id).toBe("00000000-0000-7fff-bfff-000000000000");
  });

  it("handles the 48-bit extremes", () => {
    expect(newUuidV7(0, BYTES).startsWith("00000000-0000-7")).toBe(true);
    expect(newUuidV7(2 ** 48 - 1, BYTES).startsWith("ffffffff-ffff-7")).toBe(true);
  });

  it("is pure: same input, same output, input untouched", () => {
    const bytes = Uint8Array.from(BYTES);
    expect(newUuidV7(MS, bytes)).toBe(newUuidV7(MS, bytes));
    expect(bytes).toEqual(BYTES);
  });

  it("rejects out of range ms and wrong random length", () => {
    expect(() => newUuidV7(-1, BYTES)).toThrow(RangeError);
    expect(() => newUuidV7(2 ** 48, BYTES)).toThrow(RangeError);
    expect(() => newUuidV7(1.5, BYTES)).toThrow(RangeError);
    expect(() => newUuidV7(Number.NaN, BYTES)).toThrow(RangeError);
    expect(() => newUuidV7(MS, new Uint8Array(9))).toThrow(RangeError);
    expect(() => newUuidV7(MS, new Uint8Array(11))).toThrow(RangeError);
  });

  it("always produces an id isUuidV7 accepts, with ms in the first 48 bits (property)", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 48 - 1 }), fc.uint8Array({ minLength: 10, maxLength: 10 }), (ms, rnd) => {
        const id = newUuidV7(ms, rnd);
        expect(isUuidV7(id)).toBe(true);
        expect(Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16)).toBe(ms);
      }),
    );
  });
});

describe("isUuidV7", () => {
  it("accepts a lowercase canonical v7", () => {
    expect(isUuidV7("017f22e2-79b0-7001-8203-040506070809")).toBe(true);
    for (const variant of "89ab") expect(isUuidV7(`017f22e2-79b0-7001-${variant}203-040506070809`)).toBe(true);
  });

  it("rejects uppercase, other versions, other variants and bad shapes", () => {
    expect(isUuidV7("017F22E2-79B0-7001-8203-040506070809")).toBe(false);
    expect(isUuidV7("017f22e2-79b0-4001-8203-040506070809")).toBe(false);
    expect(isUuidV7("017f22e2-79b0-7001-c203-040506070809")).toBe(false);
    expect(isUuidV7("017f22e2-79b0-7001-7203-040506070809")).toBe(false);
    expect(isUuidV7("017f22e279b0-7001-8203-040506070809")).toBe(false);
    expect(isUuidV7("017f22e2-79b0-7001-8203-040506070809\n")).toBe(false);
    expect(isUuidV7(" 017f22e2-79b0-7001-8203-040506070809")).toBe(false);
    expect(isUuidV7("")).toBe(false);
  });
});
