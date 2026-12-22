import { describe, expect, it } from "vitest";
import { toHex } from "../src/encoding.ts";
import { headerSignerKey, headerSigningInput, OpHeaderSchema, TRUST_TYPES } from "../src/header.ts";
import { B64U_RE, b64uLength, HLC_RE, UUID_V7_RE } from "../src/schemas/primitives.ts";
import { goldenHeaders, goldenInvalidHeaders, goldenKeys } from "./golden.ts";

describe("primitives", () => {
  it("computes base64url lengths", () => {
    expect([16, 32, 64, 1120, 1216].map(b64uLength)).toEqual([22, 43, 86, 1494, 1622]);
  });

  it("exposes the id regexes", () => {
    expect(UUID_V7_RE.test("01900000-0000-7000-8000-000000000001")).toBe(true);
    expect(UUID_V7_RE.test("01900000-0000-4000-8000-000000000001")).toBe(false);
    expect(HLC_RE.test("0mjuohtjk-0002")).toBe(true);
    expect(HLC_RE.test("0MJUOHTJK-0002")).toBe(false);
    expect(B64U_RE.test("abc-_")).toBe(true);
    expect(B64U_RE.test("abc=")).toBe(false);
  });
});

describe("OpHeaderSchema", () => {
  it("lists the trust types", () => {
    expect(TRUST_TYPES).toEqual(["device-add", "device-remove", "key-epoch", "recovery-rotate"]);
  });

  it.each(goldenHeaders())("accepts golden header $name and returns it unchanged", ({ header }) => {
    expect(OpHeaderSchema.parse(header)).toEqual(header);
  });

  it.each(goldenInvalidHeaders())("rejects invalid header $name ($reason)", ({ header }) => {
    expect(OpHeaderSchema.safeParse(header).success).toBe(false);
  });

  it("rejects a header with a missing required field, one field at a time", () => {
    const plain = goldenHeaders()[0]?.header ?? {};
    for (const key of Object.keys(plain)) {
      const { [key]: _removed, ...rest } = plain;
      expect(OpHeaderSchema.safeParse(rest).success, key).toBe(false);
    }
  });

  it("rejects non-objects", () => {
    for (const value of [null, 1, "x", [], undefined]) expect(OpHeaderSchema.safeParse(value).success).toBe(false);
  });
});

describe("headerSigningInput", () => {
  it.each(goldenHeaders())("matches the golden signing input for $name", ({ unsigned, header, signingInputHex }) => {
    expect(toHex(headerSigningInput(unsigned as never))).toBe(signingInputHex);
    expect(toHex(headerSigningInput(header as never))).toBe(signingInputHex);
  });

  it("covers every field except the signature", () => {
    const entry = goldenHeaders().find((h) => h.name === "recovery-rotate");
    const text = new TextDecoder().decode(headerSigningInput(entry?.header as never));
    const keys = Object.keys(JSON.parse(text) as object).sort();
    expect(keys).toEqual(Object.keys(entry?.unsigned ?? {}).sort());
    expect(keys).not.toContain("signature");
  });
});

describe("headerSignerKey", () => {
  it("is signerKey on a trust op and deviceId otherwise", () => {
    const keys = goldenKeys();
    const byName = Object.fromEntries(goldenHeaders().map((h) => [h.name, h.header]));
    expect(headerSignerKey(byName["plain-op"] as never)).toBe(keys["deviceA"]?.publicKey);
    expect(headerSignerKey(byName["first-device-add-signed-by-recovery"] as never)).toBe(keys["recovery"]?.publicKey);
  });
});
