import { b64uEncode, type UnsignedOpHeader } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { createNobleCrypto } from "../../../src/adapters/crypto-noble/index.ts";
import { wrapEpochKey } from "../../../src/adapters/crypto-noble/wrap.ts";
import type { Crypto, SealedBootstrap, StagedIdentity } from "../../../src/core/ports/crypto.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { codeOf, codeOfAsync, homeDir, readKeys, TEST_PHRASE, writeKeys } from "./support.ts";

const OP = "01900000-0000-7000-8000-000000000001";
const AT = { opId: OP, part: "content" } as const;
const text = new TextEncoder().encode("made up");

function unsigned(crypto: Crypto, extra: Partial<UnsignedOpHeader> = {}): UnsignedOpHeader {
  return {
    v: 1,
    opId: OP,
    hlc: "000000001-0000",
    deviceId: crypto.device().deviceId,
    syncGroupId: b64uEncode(new Uint8Array(16).fill(0x07)),
    structureHash: crypto.hash(text),
    contentHash: crypto.hash(text),
    ...extra,
  };
}

function bootstrapOf(crypto: Crypto, staged: StagedIdentity): SealedBootstrap {
  const session = crypto.recovery.open(TEST_PHRASE);
  const genesis = staged.signGenesis(
    {
      type: "facta-group-genesis",
      syncGroupId: staged.group.syncGroupId,
      recoverySignKey: staged.group.recovery.signPublicKey,
      createdAtMs: 5,
    },
    session,
  );
  const structure = staged.seal({ opId: OP, part: "structure", plaintext: text });
  const content = staged.seal({ ...AT, plaintext: text });
  const header = staged.signHeader(unsigned(crypto));
  return { genesis, ops: [{ header, structure, content }] };
}

describe("the Crypto port", () => {
  const makeDir = useTempDirs();
  const device = async (seed: number) => {
    const home = await homeDir(makeDir);
    await writeKeys(home, new Uint8Array(32).fill(seed));
    return { home, crypto: createNobleCrypto({ factaHome: home }) };
  };
  const recoveryKeys = (crypto: Crypto) => crypto.recovery.open(TEST_PHRASE).publicKeys;
  const initialised = async (seed: number) => {
    const made = await device(seed);
    const staged = made.crypto.beginIdentity({ recovery: recoveryKeys(made.crypto) });
    const bootstrap = bootstrapOf(made.crypto, staged);
    await staged.commit(bootstrap);
    return { ...made, staged, bootstrap };
  };

  it("has no group, epochs or bootstrap before recovery keys exist", async () => {
    const { crypto } = await device(1);
    expect(crypto.group()).toBeNull();
    expect(crypto.epochIds()).toEqual([]);
    expect(crypto.currentEpochId()).toBeNull();
    expect(crypto.pendingBootstrap()).toBeNull();
    expect(codeOf(() => crypto.seal({ ...AT, plaintext: text }))).toBe("no-group");
    expect(await codeOfAsync(crypto.createEpoch())).toBe("no-group");
  });

  it("writes nothing until commit, and nothing after discard", async () => {
    const { home, crypto } = await device(1);
    const before = await readKeys(home);
    const staged = crypto.beginIdentity({ recovery: recoveryKeys(crypto) });
    staged.seal({ ...AT, plaintext: text });
    expect(await readKeys(home)).toEqual(before);
    staged.discard();
    expect(await readKeys(home)).toEqual(before);
    expect(() => staged.seal({ ...AT, plaintext: text })).toThrow(/finished/);
  });

  it("commits the recovery keys, the first epoch and the bootstrap", async () => {
    const { home, crypto, staged, bootstrap } = await initialised(1);
    const file = await readKeys(home);
    expect(file.group.recovery).toEqual(recoveryKeys(crypto));
    expect(file.currentEpochId).toBe(staged.epochId);
    expect(file.epochs).toHaveLength(1);
    expect(crypto.pendingBootstrap()).toEqual(bootstrap);
    expect(crypto.group()).toEqual(staged.group);
    expect(crypto.epochIds()).toEqual([staged.epochId]);
    // A second load reads what was written.
    const again = createNobleCrypto({ factaHome: home });
    expect(again.pendingBootstrap()).toEqual(bootstrap);
    const blob = bootstrap.ops[0]?.content as Uint8Array;
    expect(again.open({ ...AT, blob })).toEqual(text);
    expect(codeOf(() => crypto.beginIdentity({ recovery: recoveryKeys(crypto) }))).toBe("group-exists");
  });

  it("refuses to commit over keys another process created meanwhile", async () => {
    const { home, crypto } = await device(1);
    const other = createNobleCrypto({ factaHome: home });
    const first = crypto.beginIdentity({ recovery: recoveryKeys(crypto) });
    const second = other.beginIdentity({ recovery: recoveryKeys(other) });
    await first.commit(bootstrapOf(crypto, first));
    expect(await codeOfAsync(second.commit(bootstrapOf(other, second)))).toBe("group-exists");
    expect((await readKeys(home)).currentEpochId).toBe(first.epochId);
  });

  it("clears the bootstrap once", async () => {
    const { home, crypto } = await initialised(1);
    await crypto.clearBootstrap();
    expect(crypto.pendingBootstrap()).toBeNull();
    expect((await readKeys(home)).bootstrap).toBeUndefined();
    expect(crypto.group()).not.toBeNull();
  });

  it("creates an epoch without switching to it, then switches", async () => {
    const { crypto, staged } = await initialised(1);
    const epochId = await crypto.createEpoch();
    expect(crypto.currentEpochId()).toBe(staged.epochId);
    expect(crypto.epochIds()).toEqual([staged.epochId, epochId]);
    const before = crypto.seal({ ...AT, plaintext: text });
    await crypto.setCurrentEpoch(epochId);
    const after = crypto.seal({ ...AT, plaintext: text });
    expect(after.subarray(1, 17)).not.toEqual(before.subarray(1, 17));
    expect(crypto.open({ ...AT, blob: before })).toEqual(text);
    const unknown = "01900000-0000-7000-8000-0000000000ff";
    expect(await codeOfAsync(crypto.setCurrentEpoch(unknown))).toBe("unknown-epoch");
    expect(codeOf(() => crypto.wrapKey(unknown, crypto.device().kemPublicKey))).toBe("unknown-epoch");
  });

  it("discards an epoch key for good, and only that one", async () => {
    const { crypto, home, staged } = await initialised(1);
    const epochId = await crypto.createEpoch();
    const other = await crypto.createEpoch();

    await crypto.discardEpoch(epochId);

    expect(crypto.epochIds()).toEqual([staged.epochId, other]);
    expect(createNobleCrypto({ factaHome: home }).epochIds()).toEqual([staged.epochId, other]);
    expect((await readKeys(home)).epochs).toHaveLength(2);
  });

  it("does nothing when asked to discard an epoch it does not hold", async () => {
    const { crypto, home, staged } = await initialised(1);
    const before = await readKeys(home);

    await crypto.discardEpoch("01900000-0000-7000-8000-0000000000ff");

    expect(crypto.epochIds()).toEqual([staged.epochId]);
    expect(await readKeys(home)).toEqual(before);
  });

  it("refuses to discard the current epoch", async () => {
    const { crypto, staged } = await initialised(1);

    expect(await codeOfAsync(crypto.discardEpoch(staged.epochId))).toBe("malformed");

    expect(crypto.epochIds()).toEqual([staged.epochId]);
  });

  it("joins a group: unwraps the epoch key, then adopts the group", async () => {
    const first = await initialised(1);
    const joiner = await device(2);
    const epochId = first.staged.epochId;
    const wrapped = first.crypto.wrapKey(epochId, joiner.crypto.device().kemPublicKey);
    const group = first.crypto.group();
    if (group === null) throw new Error("no group");
    expect(await codeOfAsync(joiner.crypto.adoptGroup(group, epochId))).toBe("unknown-epoch");
    await joiner.crypto.unwrapKey(epochId, wrapped);
    await joiner.crypto.adoptGroup(group, epochId);
    expect(joiner.crypto.group()).toEqual(group);
    const blob = first.crypto.seal({ ...AT, plaintext: text });
    expect(joiner.crypto.open({ ...AT, blob })).toEqual(text);
    expect((await readKeys(joiner.home)).group.syncGroupId).toBe(group.syncGroupId);
    expect(await codeOfAsync(joiner.crypto.adoptGroup(group, epochId))).toBe("group-exists");
  });

  it("will not unwrap with another device's key or under another epoch id", async () => {
    const first = await initialised(1);
    const joiner = await device(2);
    const stranger = await device(3);
    const epochId = first.staged.epochId;
    const wrapped = first.crypto.wrapKey(epochId, joiner.crypto.device().kemPublicKey);
    expect(await codeOfAsync(stranger.crypto.unwrapKey(epochId, wrapped))).toBe("auth-failed");
    const other = "01900000-0000-7000-8000-0000000000e2";
    expect(await codeOfAsync(joiner.crypto.unwrapKey(other, wrapped))).toBe("auth-failed");
    expect(await codeOfAsync(joiner.crypto.unwrapKey("not-an-id", wrapped))).toBe("malformed");
    expect(stranger.crypto.epochIds()).toEqual([]);
  });

  it("keeps the key it has for an epoch and refuses another one", async () => {
    const { home, crypto, staged } = await initialised(1);
    const before = await readKeys(home);
    const kem = Buffer.from(crypto.device().kemPublicKey, "base64url");
    const other = wrapEpochKey(staged.epochId, new Uint8Array(32).fill(0x33), kem);
    expect(await codeOfAsync(crypto.unwrapKey(staged.epochId, other))).toBe("malformed");
    await crypto.unwrapKey(staged.epochId, crypto.wrapKey(staged.epochId, crypto.device().kemPublicKey));
    expect(await readKeys(home)).toEqual(before);
  });

  it("refuses to adopt a group that is not well formed", async () => {
    const { home, crypto } = await device(1);
    const before = await readKeys(home);
    const group = { syncGroupId: "short", recovery: { signPublicKey: "x", kemPublicKey: "y" } };
    expect(await codeOfAsync(crypto.adoptGroup(group, OP))).toBe("malformed");
    expect(await readKeys(home)).toEqual(before);
  });

  it("lets a recovery session unwrap into the key ring", async () => {
    const first = await initialised(1);
    const recovered = await device(4);
    const session = recovered.crypto.recovery.open(TEST_PHRASE);
    const epochId = first.staged.epochId;
    await session.unwrapKey(epochId, first.crypto.wrapKey(epochId, session.publicKeys.kemPublicKey));
    session.dispose();
    const blob = first.crypto.seal({ ...AT, plaintext: text });
    expect(recovered.crypto.open({ ...AT, blob })).toEqual(text);
  });
});
