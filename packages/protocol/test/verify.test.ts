import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { canonicalBytes } from "../src/canonical.ts";
import { b64uDecode, b64uEncode, fromHex, utf8 } from "../src/encoding.ts";
import { headerSignerKey, headerSigningInput } from "../src/header.ts";
import { verifyEd25519, verifyHeaderSignature, verifyObjectSignature } from "../src/verify.ts";
import { goldenSeed } from "../src/testing/golden.ts";
import { goldenHeaders, goldenKeys } from "./golden.ts";

const L = 2n ** 252n + 27742317777372353535851937790883648493n; // Ed25519 group order (RFC 8032)

function mutateText(value: string | number): string | number {
  if (typeof value === "number") return value + 1;
  return (value.startsWith("A") ? "B" : "A") + value.slice(1);
}

describe("verifyHeaderSignature", () => {
  it.each(goldenHeaders())("accepts golden header $name", ({ header }) => {
    expect(verifyHeaderSignature(header as never)).toBe(true);
  });

  describe.each(goldenHeaders())("header $name after one change", ({ header }) => {
    const fields = Object.keys(header).filter((key) => key !== "signature");
    it.each(fields)("is rejected when %s changes", (field) => {
      const changed = { ...header, [field]: mutateText(header[field] ?? "") };
      expect(verifyHeaderSignature(changed as never)).toBe(false);
    });

    it("is rejected when one signature bit flips", () => {
      const sig = b64uDecode(String(header["signature"])) ?? new Uint8Array(0);
      const flipped = Uint8Array.from(sig, (byte, i) => (i === 10 ? byte ^ 1 : byte));
      expect(verifyHeaderSignature({ ...header, signature: b64uEncode(flipped) } as never)).toBe(false);
    });

    it("is rejected when an extra field is added", () => {
      expect(verifyHeaderSignature({ ...header, trustType: "key-epoch", extra: "x" } as never)).toBe(false);
    });
  });

  it("rejects a plain op that carries signerKey, even when that key signed it", () => {
    // Without the shape check, an attacker could add their own signerKey to a plain op and sign it.
    const plain = goldenHeaders().find((h) => h.header["trustType"] === undefined);
    if (plain === undefined) throw new Error("no plain golden header");
    const seed = goldenSeed("deviceC");
    const attackerKey = b64uEncode(ed25519.getPublicKey(seed));
    const { signature: _drop, ...rest } = plain.header as Record<string, unknown>;
    const unsigned = { ...rest, signerKey: attackerKey };
    const signature = b64uEncode(ed25519.sign(headerSigningInput(unsigned as never), seed));
    const forged = { ...unsigned, signature };
    expect(verifyEd25519(signature, headerSigningInput(unsigned as never), attackerKey)).toBe(true);
    expect(verifyHeaderSignature(forged as never)).toBe(false);
  });

  it("verifies a trust op under signerKey, not under the author", () => {
    const entry = goldenHeaders().find((h) => h.name === "first-device-add-signed-by-recovery");
    const header = entry?.header as never;
    expect(headerSignerKey(header)).not.toBe((header as { deviceId: string }).deviceId);
    expect(verifyHeaderSignature(header)).toBe(true);
    expect(verifyHeaderSignature({ ...(header as object), signerKey: (header as { deviceId: string }).deviceId } as never)).toBe(false);
  });
});

describe("verifyEd25519", () => {
  const keys = goldenKeys();
  const publicKey = keys["deviceA"]?.publicKey ?? "";
  const message = utf8("hello");
  const secret = ed25519.keygen(fromHex(keys["deviceA"]?.seedHex ?? "")).secretKey;
  const signature = b64uEncode(ed25519.sign(message, secret));

  it("accepts a valid signature", () => {
    expect(verifyEd25519(signature, message, publicKey)).toBe(true);
  });

  it("returns false, never throws, for malformed inputs", () => {
    for (const bad of ["", "!!!", signature.slice(0, 85), `${signature}A`, `${signature.slice(0, 85)}=`, signature.slice(0, 85) + "B"]) {
      expect(verifyEd25519(bad, message, publicKey), bad).toBe(false);
    }
    for (const bad of ["", publicKey.slice(0, 42), `${publicKey}A`, "-".repeat(43)]) {
      expect(verifyEd25519(signature, message, bad), bad).toBe(false);
    }
  });

  it("rejects a malleable signature (S + L), as strict RFC 8032 requires", () => {
    const sig = ed25519.sign(message, secret);
    const s = [...sig.slice(32)].reduceRight((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
    const bumped = s + L;
    const tail = Uint8Array.from({ length: 32 }, (_, i) => Number((bumped >> BigInt(8 * i)) & 0xffn));
    const forged = Uint8Array.from([...sig.slice(0, 32), ...tail]);
    expect(verifyEd25519(b64uEncode(forged), message, publicKey)).toBe(false);
  });

  it("rejects non-canonical point encodings that ZIP-215 would accept", () => {
    // The identity point encoded with y = p + 1 (non-canonical), used as both key and R, with S = 0.
    const identity = Uint8Array.from([0xee, ...new Array<number>(30).fill(0xff), 0x7f]);
    const forged = Uint8Array.from([...identity, ...new Uint8Array(32)]);
    // Guard: the library really does accept it in ZIP-215 mode, so the strict check below can fail.
    expect(ed25519.verify(forged, message, identity, { zip215: true })).toBe(true);
    expect(verifyEd25519(b64uEncode(forged), message, b64uEncode(identity))).toBe(false);
  });
});

describe("verifyObjectSignature", () => {
  const keys = goldenKeys();
  const publicKey = keys["recovery"]?.publicKey ?? "";
  const body = { type: "facta-test-object", n: 7 };
  const secret = ed25519.keygen(fromHex(keys["recovery"]?.seedHex ?? "")).secretKey;
  const signed = { ...body, signature: b64uEncode(ed25519.sign(canonicalBytes(body), secret)) };

  it("verifies the JCS of the object without its signature", () => {
    expect(verifyObjectSignature(signed, publicKey)).toBe(true);
  });

  it("fails when a field changes or the key is wrong", () => {
    expect(verifyObjectSignature({ ...signed, n: 8 }, publicKey)).toBe(false);
    expect(verifyObjectSignature(signed, keys["deviceA"]?.publicKey ?? "")).toBe(false);
  });

  it("returns false for an object the encoder rejects", () => {
    expect(verifyObjectSignature({ ...signed, n: Number.NaN }, publicKey)).toBe(false);
  });
});
