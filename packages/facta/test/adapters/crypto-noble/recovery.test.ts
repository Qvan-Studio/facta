import { createHash, createPrivateKey, createPublicKey, hkdfSync, pbkdf2Sync } from "node:crypto";
import { b64uDecode, b64uEncode, utf8, verifyEd25519 } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import {
  createRecoverySession,
  deriveRecoveryKeys,
  generatePhrase,
  isValidPhrase,
} from "../../../src/adapters/crypto-noble/recovery.ts";
import { codeOf, TEST_PHRASE } from "./support.ts";
import frozen from "./vectors/facta-derivation.json" with { type: "json" };

/* A second derivation with node:crypto only, so the frozen vector does not just repeat noble. */
const PKCS8 = {
  ed25519: "302e020100300506032b657004220420",
  x25519: "302e020100300506032b656e04220420",
  mlkem768: "3054020100300b060960864801650304040204428040",
} as const;
const publicOf = (kind: keyof typeof PKCS8, secret: Uint8Array): Buffer => {
  const der = Buffer.concat([Buffer.from(PKCS8[kind], "hex"), secret]);
  const spki = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({
    format: "der",
    type: "spki",
  });
  return spki.subarray(spki.length - (kind === "mlkem768" ? 1184 : 32));
};

function independentKeys(phrase: string): { signPublicKey: string; kemPublicKey: string } {
  const seed64 = pbkdf2Sync(phrase, "mnemonic", 2048, 64, "sha512");
  const hkdf = (label: string): Buffer => Buffer.from(hkdfSync("sha256", seed64, new Uint8Array(0), label, 32));
  const signSeed = hkdf("facta/recovery/sign/v1");
  // X-Wing key generation: SHAKE256(seed, 96) = ML-KEM-768 seed (64) || X25519 secret key (32).
  const expanded = createHash("shake256", { outputLength: 96 }).update(hkdf("facta/recovery/kem/v1")).digest();
  const kem = Buffer.concat([publicOf("mlkem768", expanded.subarray(0, 64)), publicOf("x25519", expanded.subarray(64))]);
  return { signPublicKey: b64uEncode(publicOf("ed25519", signSeed)), kemPublicKey: b64uEncode(kem) };
}

describe("recovery phrase", () => {
  it("generates 24 valid words, different each time", () => {
    const phrase = generatePhrase();
    expect(phrase.split(" ")).toHaveLength(24);
    expect(isValidPhrase(phrase)).toBe(true);
    expect(generatePhrase()).not.toBe(phrase);
  });

  it.each([
    ["12 words", `${"abandon ".repeat(11)}about`],
    ["a bad checksum", "abandon ".repeat(24).trim()],
    ["a word outside the list", `${"abandon ".repeat(23)}facta`],
    ["23 words", "abandon ".repeat(23).trim()],
    ["nothing", ""],
  ])("rejects %s", (_name, phrase) => {
    expect(isValidPhrase(phrase)).toBe(false);
    expect(codeOf(() => deriveRecoveryKeys(phrase))).toBe("invalid-phrase");
  });

  it("normalizes case and whitespace", () => {
    const messy = `  \n${TEST_PHRASE.toUpperCase().replaceAll(" ", " \t ")}  `;
    expect(isValidPhrase(messy)).toBe(true);
    expect(deriveRecoveryKeys(messy).publicKeys).toEqual(deriveRecoveryKeys(TEST_PHRASE).publicKeys);
  });

  it("derives the frozen public keys", () => {
    expect(deriveRecoveryKeys(TEST_PHRASE).publicKeys).toEqual(frozen.publicKeys);
  });

  it("froze what node:crypto derives from the same labels", () => {
    expect(independentKeys(TEST_PHRASE)).toEqual(frozen.publicKeys);
  });
});

describe("recovery session", () => {
  const session = () => createRecoverySession(deriveRecoveryKeys(TEST_PHRASE), () => undefined);

  it("signs with the recovery signing key", () => {
    const { publicKeys, sign } = session();
    expect(verifyEd25519(sign(utf8("made up")), utf8("made up"), publicKeys.signPublicKey)).toBe(true);
  });

  it("wipes its seeds on dispose and refuses further use", async () => {
    const keys = deriveRecoveryKeys(TEST_PHRASE);
    const open = createRecoverySession(keys, () => undefined);
    open.dispose();
    expect([...keys.signSeed, ...keys.kemSeed].every((byte) => byte === 0)).toBe(true);
    expect(() => open.sign(utf8("made up"))).toThrow(/disposed/);
    await expect(open.unwrapKey("01900000-0000-7000-8000-0000000000e1", "AAAA")).rejects.toThrow(/disposed/);
    expect(b64uDecode(open.publicKeys.signPublicKey)).toHaveLength(32);
  });
});
