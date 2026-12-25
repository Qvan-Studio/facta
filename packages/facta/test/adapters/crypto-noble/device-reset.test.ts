import { readFile } from "node:fs/promises";
import { headerSigningInput, type UnsignedOpHeader } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { createNobleCrypto } from "../../../src/adapters/crypto-noble/index.ts";
import { loadOrCreateDeviceIdentity } from "../../../src/home/identity.ts";
import { factaPaths } from "../../../src/home/paths.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { codeOf, homeDir, keyFilePath, readKeys, TEST_PHRASE, writeKeys } from "./support.ts";

/* The new device key of `facta device reset`, and the old one kept until the relay has the new one. */

const EPOCH = "01900000-0000-7000-8000-000000000001";
const EPOCH_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";

describe("device reset in the key file", () => {
  const temp = useTempDirs();

  async function made() {
    const home = await homeDir(temp);
    await writeKeys(home, new Uint8Array(32).fill(1), {
      epochs: [{ epochId: EPOCH, key: EPOCH_KEY, addedAtMs: 1 }],
      currentEpochId: EPOCH,
      somethingNewer: { kept: true },
    });
    const crypto = createNobleCrypto({ factaHome: home });
    const recovery = crypto.recovery.open(TEST_PHRASE);
    await crypto.adoptGroup({ syncGroupId: "BwcHBwcHBwcHBwcHBwcHBw", recovery: recovery.publicKeys }, EPOCH);
    const seed = (await readKeys(home))["device"].signSeed as string;
    return { home, crypto, before: crypto.device(), seed };
  }

  const unsigned = (deviceId: string, signerKey: string): UnsignedOpHeader => ({
    v: 1,
    opId: EPOCH,
    hlc: "0mjuohsrs-0000",
    deviceId,
    syncGroupId: "BwcHBwcHBwcHBwcHBwcHBw",
    structureHash: "A".repeat(43),
    contentHash: "A".repeat(43),
    trustType: "device-add",
    subjectKey: deviceId,
    signerKey,
  });

  it("stages a new signing key without touching the file", async () => {
    const { home, crypto, before } = await made();
    const text = await readFile(keyFilePath(home), "utf8");

    const session = crypto.beginDeviceReset();

    expect(session.oldDeviceId).toBe(before.deviceId);
    expect(session.next.deviceId).not.toBe(before.deviceId);
    expect(session.next.kemPublicKey).toBe(before.kemPublicKey);
    expect(crypto.device()).toEqual(before);
    expect(await readFile(keyFilePath(home), "utf8")).toBe(text);
    expect(crypto.pendingDeviceReset()).toBeNull();
  });

  it("signs a header of the new id with the old key, and requests as the old device", async () => {
    const { crypto, before } = await made();
    const session = crypto.beginDeviceReset();

    const header = session.signHeaderAsOld(unsigned(session.next.deviceId, before.deviceId));

    expect(crypto.verifyHeader(header)).toBe(true);
    const message = headerSigningInput(header);
    expect(session.asOld.publicKey).toBe(before.deviceId);
    expect(crypto.verify(session.asOld.sign(message), message, before.deviceId)).toBe(true);
    const named = unsigned(session.next.deviceId, session.next.deviceId);
    expect(codeOf(() => session.signHeaderAsOld(named))).toBe("malformed");
  });

  it("writes the new key and keeps the old one in one go, with everything else unchanged", async () => {
    const { home, crypto, before, seed } = await made();
    const earlier = await readKeys(home);
    const session = crypto.beginDeviceReset();

    await session.commit();

    const file = await readKeys(home);
    expect(file["device"].deviceId).toBe(session.next.deviceId);
    expect(file["retiring"]).toEqual({ deviceId: before.deviceId, signSeed: seed });
    for (const field of ["group", "epochs", "currentEpochId", "somethingNewer"]) expect(file[field]).toEqual(earlier[field]);
    expect([file["device"].kemSeed, file["device"].kemPublicKey]).toEqual([earlier["device"].kemSeed, before.kemPublicKey]);
    expect(crypto.device()).toEqual(session.next);
    const message = new TextEncoder().encode("request");
    expect(crypto.verify(crypto.sign(message), message, session.next.deviceId)).toBe(true);
    expect((await loadOrCreateDeviceIdentity(factaPaths({ FACTA_HOME: home }))).deviceId).toBe(session.next.deviceId);
  });

  it("gives the same pending session after the file is opened again, and refuses a second reset", async () => {
    const { home, crypto, before } = await made();
    const first = crypto.beginDeviceReset();
    await first.commit();

    const reopened = createNobleCrypto({ factaHome: home });
    const pending = reopened.pendingDeviceReset()!;

    expect([pending.oldDeviceId, pending.next]).toEqual([before.deviceId, first.next]);
    const header = pending.signHeaderAsOld(unsigned(pending.next.deviceId, before.deviceId));
    expect(reopened.verifyHeader(header)).toBe(true);
    await pending.commit();
    expect(reopened.device()).toEqual(first.next);
    expect(() => reopened.beginDeviceReset()).toThrow("a device reset is pending");
  });

  it("removes the old seed from the file on finish", async () => {
    const { home, crypto, seed } = await made();
    const session = crypto.beginDeviceReset();
    await session.commit();

    await session.finish();
    await session.finish();

    const text = await readFile(keyFilePath(home), "utf8");
    expect(text).not.toContain(seed);
    expect(text).not.toContain("retiring");
    expect(crypto.pendingDeviceReset()).toBeNull();
    expect(crypto.device()).toEqual(session.next);
  });

  it("changes no file on discard, and the session is unusable then", async () => {
    const { home, crypto, before } = await made();
    const text = await readFile(keyFilePath(home), "utf8");
    const session = crypto.beginDeviceReset();

    session.discard();

    expect(await readFile(keyFilePath(home), "utf8")).toBe(text);
    await expect(session.commit()).rejects.toThrow("discarded");
    expect(() => session.asOld.sign(new Uint8Array(1))).toThrow("discarded");
    expect(crypto.device()).toEqual(before);
  });

  it("refuses a key file whose retiring seed is another key's", async () => {
    const { home, crypto, seed } = await made();
    await crypto.beginDeviceReset().commit();
    const file = await readKeys(home);
    const wrong = { ...file, retiring: { deviceId: file["device"].deviceId, signSeed: seed } };
    await writeKeys(home, new Uint8Array(32).fill(1), wrong);

    expect(() => createNobleCrypto({ factaHome: home })).toThrow("is corrupt");
  });
});
