import { b64uEncode, fromHex, headerSigningInput, type UnsignedOpHeader } from "@qvan-studio/facta-protocol";
import { goldenSeed, loadGolden, type GoldenKeyName } from "@qvan-studio/facta-protocol/testing";
import { describe, expect, it } from "vitest";
import { createNobleCrypto } from "../../../src/adapters/crypto-noble/index.ts";
import { createRecoverySession } from "../../../src/adapters/crypto-noble/recovery.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { codeOf, homeDir, writeKeys } from "./support.ts";

interface GoldenHeader {
  readonly name: string;
  readonly signer: GoldenKeyName;
  readonly unsigned: UnsignedOpHeader;
  readonly signingInputHex: string;
  readonly header: UnsignedOpHeader & { signature: string };
}
const golden = loadGolden("headers") as GoldenHeader[];

/** A recovery session over a raw golden seed (no phrase derives it). */
const goldenRecovery = () => {
  const signSeed = goldenSeed("recovery");
  const signPublicKey = golden.find((g) => g.signer === "recovery")?.unsigned.signerKey as string;
  return createRecoverySession(
    { publicKeys: { signPublicKey, kemPublicKey: "" }, signSeed, kemSeed: new Uint8Array(32) },
    () => undefined,
  );
};

describe("header signatures", () => {
  const makeDir = useTempDirs();
  const cryptoFor = async (seed: Uint8Array) => {
    const home = await homeDir(makeDir);
    await writeKeys(home, seed);
    return createNobleCrypto({ factaHome: home });
  };

  it("covers device and recovery signers", () => {
    expect(new Set(golden.map((g) => g.signer)).has("recovery")).toBe(true);
    expect(golden.length).toBeGreaterThan(3);
  });

  it.each(golden)("reproduces the golden signature: $name", async (vector) => {
    const recovery = vector.signer === "recovery";
    const crypto = await cryptoFor(goldenSeed(recovery ? "deviceA" : vector.signer));
    expect(headerSigningInput(vector.unsigned)).toEqual(fromHex(vector.signingInputHex));
    const signed = crypto.signHeader(vector.unsigned, recovery ? goldenRecovery() : undefined);
    expect(signed).toEqual(vector.header);
    expect(crypto.verifyHeader(signed)).toBe(true);
  });

  it("rejects a change to any header field or signature byte", async () => {
    const crypto = await cryptoFor(goldenSeed("deviceA"));
    const signed = golden.find((g) => g.name === "first-device-add-signed-by-recovery")?.header;
    if (signed === undefined) throw new Error("golden header missing");
    expect(crypto.verifyHeader(signed)).toBe(true);
    const changed = Object.entries(signed).map(([field, value]) => {
      const next = typeof value === "number" ? value + 1 : `${value[0] === "0" ? "1" : "0"}${value.slice(1)}`;
      return [field, crypto.verifyHeader({ ...signed, [field]: next })] as const;
    });
    expect(changed.filter(([, ok]) => ok)).toEqual([]);
    const signature = Buffer.from(signed.signature, "base64url");
    const accepted = [...signature.keys()].filter((i) => {
      const bytes = Uint8Array.from(signature);
      bytes[i] = (bytes[i] ?? 0) ^ 1;
      return crypto.verifyHeader({ ...signed, signature: b64uEncode(bytes) });
    });
    expect(accepted).toEqual([]);
  });

  it("will not sign a header that names another signer", async () => {
    const crypto = await cryptoFor(goldenSeed("deviceB"));
    const fromRecovery = golden.find((g) => g.signer === "recovery")?.unsigned as UnsignedOpHeader;
    const byDeviceA = golden.find((g) => g.name === "device-add-signed-by-another-device")?.unsigned as UnsignedOpHeader;
    expect(codeOf(() => crypto.signHeader(byDeviceA))).toBe("malformed");
    expect(codeOf(() => crypto.signHeader(byDeviceA, goldenRecovery()))).toBe("malformed");
    const { signerKey: _signer, ...unnamed } = fromRecovery;
    expect(codeOf(() => crypto.signHeader(unnamed as UnsignedOpHeader, goldenRecovery()))).toBe("malformed");
  });

  it("signs and verifies arbitrary bytes with the device key", async () => {
    const crypto = await cryptoFor(goldenSeed("deviceA"));
    const message = new Uint8Array([1, 2, 3]);
    const signature = crypto.sign(message);
    expect(crypto.verify(signature, message, crypto.device().deviceId)).toBe(true);
    expect(crypto.verify(signature, new Uint8Array([1, 2, 4]), crypto.device().deviceId)).toBe(false);
  });
});
