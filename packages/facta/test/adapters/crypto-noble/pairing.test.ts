import { readFileSync } from "node:fs";
import { b64uDecode, b64uEncode } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { createNobleCrypto } from "../../../src/adapters/crypto-noble/index.ts";
import { pairingSessionKey } from "../../../src/adapters/crypto-noble/pairing.ts";
import type { PairingGrant, PairingSession, PairingTranscript } from "../../../src/core/ports/pairing.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { codeOf, codeOfAsync, homeDir, readKeys, TEST_PHRASE, writeKeys } from "./support.ts";

interface Vector {
  readonly transcript: PairingTranscript;
  readonly sharedSecret: string;
  readonly commitment: string;
  readonly transcriptHash: string;
  readonly sas: string;
  readonly sessionKey: string;
}
const vector = JSON.parse(readFileSync(new URL("./vectors/pairing.json", import.meta.url), "utf8")) as Vector;

describe("pairing crypto", () => {
  const temp = useTempDirs();

  async function device(fill: number) {
    const home = await homeDir(temp);
    await writeKeys(home, new Uint8Array(32).fill(fill));
    return createNobleCrypto({ factaHome: home });
  }

  /** Two sessions that agree, as after an honest exchange. */
  async function sessions(): Promise<{ a: PairingSession; j: PairingSession; th: string }> {
    const [a, j] = [(await device(1)).pairing, (await device(2)).pairing];
    const eph = j.newEphemeral();
    const { cipherText, secret } = a.encapsulate(eph.kemPublicKey);
    const th = a.transcriptHash({ ...vector.transcript, kemPublicKey: eph.kemPublicKey, cipherText });
    return { a: a.session(secret, th), j: j.session(j.decapsulate(eph.handle, cipherText), th), th };
  }

  it("matches the frozen commitment, transcript hash, SAS and session key", async () => {
    const { pairing } = await device(1);
    const { transcript } = vector;
    expect(pairing.commitment(transcript.kemPublicKey, transcript.nonceJ)).toBe(vector.commitment);
    const th = pairing.transcriptHash(transcript);
    expect(th).toBe(vector.transcriptHash);
    expect(pairing.sas(th)).toBe(vector.sas);
    const bytes = (text: string) => b64uDecode(text) as Uint8Array;
    expect(b64uEncode(pairingSessionKey(bytes(vector.sharedSecret), bytes(th)))).toBe(vector.sessionKey);
  });

  it("checks the commitment, and a changed bit in the key or nonce fails", async () => {
    const { pairing } = await device(1);
    const key = pairing.newEphemeral().kemPublicKey;
    const nonce = pairing.newNonce();
    const commitment = pairing.commitment(key, nonce);
    expect(pairing.checkCommitment(commitment, key, nonce)).toBe(true);
    const change = (text: string) => `${text[0] === "A" ? "B" : "A"}${text.slice(1)}`;
    expect(pairing.checkCommitment(commitment, change(key), nonce)).toBe(false);
    expect(pairing.checkCommitment(commitment, key, change(nonce))).toBe(false);
    expect(pairing.checkCommitment(change(commitment), key, nonce)).toBe(false);
  });

  it("opens what the other side sealed, only for the same slot and mailbox", async () => {
    const { a, j } = await sessions();
    const sealed = j.seal("j-identity", "MAILBOX-1", new Uint8Array([1, 2, 3]));
    expect([...a.open("j-identity", "MAILBOX-1", sealed)]).toEqual([1, 2, 3]);
    expect(codeOf(() => a.open("a-grant", "MAILBOX-1", sealed))).toBe("auth-failed");
    expect(codeOf(() => a.open("j-identity", "MAILBOX-2", sealed))).toBe("auth-failed");
  });

  it("does not open with the key of another exchange, and not after dispose", async () => {
    const [one, two] = [await sessions(), await sessions()];
    const sealed = one.j.seal("j-identity", "M", new Uint8Array([1]));
    expect(codeOf(() => two.a.open("j-identity", "M", sealed))).toBe("auth-failed");
    one.a.dispose();
    expect(() => one.a.open("j-identity", "M", sealed)).toThrow("disposed");
  });

  it("signs a grant with the device key, and any change fails the check", async () => {
    const crypto = await device(3);
    const eph = crypto.pairing.newEphemeral();
    const { secret } = crypto.pairing.encapsulate(eph.kemPublicKey);
    const session = crypto.pairing.session(secret, vector.transcriptHash);
    const unsigned: Omit<PairingGrant, "signature"> = {
      type: "facta-pairing-grant",
      syncGroupId: "BwcHBwcHBwcHBwcHBwcHBw",
      grantorDeviceId: crypto.device().deviceId,
      deviceAddOpId: "0194f7c2-0000-7000-8000-000000000001",
      recovery: { signPublicKey: crypto.device().deviceId, kemPublicKey: crypto.device().kemPublicKey },
      currentEpochId: "0194f7c2-0000-7000-8000-000000000002",
      epochs: [{ epochId: "0194f7c2-0000-7000-8000-000000000002", wrapped: "AAAA" }],
    };
    const grant = session.signGrant(unsigned);
    expect(session.verifyGrant(grant)).toBe(true);
    expect(session.verifyGrant({ ...grant, currentEpochId: "0194f7c2-0000-7000-8000-000000000003" })).toBe(false);
    const other = (await device(4)).device().deviceId;
    expect(session.verifyGrant({ ...grant, grantorDeviceId: other })).toBe(false);
    const parsed = crypto.pairing.parseGrant(new TextEncoder().encode(JSON.stringify(grant)));
    expect(parsed).toEqual(grant);
    expect(crypto.pairing.parseGrant(new TextEncoder().encode(JSON.stringify({ ...grant, extra: 1 })))).toBeNull();
    expect(crypto.pairing.parseIdentity(new TextEncoder().encode("not json"))).toBeNull();
  });
});

describe("abandonUnregisteredGroup", () => {
  const temp = useTempDirs();

  async function withIdentity() {
    const home = await homeDir(temp);
    await writeKeys(home, new Uint8Array(32).fill(5));
    const crypto = createNobleCrypto({ factaHome: home });
    const session = crypto.recovery.open(TEST_PHRASE);
    const staged = crypto.beginIdentity({ recovery: session.publicKeys });
    const genesis = staged.signGenesis(
      { type: "facta-group-genesis", syncGroupId: staged.group.syncGroupId, recoverySignKey: session.publicKeys.signPublicKey, createdAtMs: 1 },
      session,
    );
    await staged.commit({ genesis, ops: [] });
    session.dispose();
    return { home, crypto };
  }

  it("drops the recovery keys, epochs and bootstrap and keeps the device keys", async () => {
    const { home, crypto } = await withIdentity();
    const before = await readKeys(home);
    await crypto.abandonUnregisteredGroup();
    const after = await readKeys(home);
    expect(after.device).toEqual(before.device);
    expect(after.group).toEqual({ syncGroupId: before.group.syncGroupId });
    expect(after).not.toHaveProperty("epochs");
    expect(after).not.toHaveProperty("currentEpochId");
    expect(after).not.toHaveProperty("bootstrap");
    expect(crypto.group()).toBeNull();
    await crypto.abandonUnregisteredGroup(); // nothing left: a no-op
  });

  it("refuses once the identity was registered", async () => {
    const { home, crypto } = await withIdentity();
    await crypto.clearBootstrap();
    const before = await readKeys(home);
    expect(await codeOfAsync(crypto.abandonUnregisteredGroup())).toBe("group-exists");
    expect(await readKeys(home)).toEqual(before);
  });
});
