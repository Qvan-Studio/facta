import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  GroupGenesisSchema,
  replayTrust,
  verifyHeaderSignature,
  verifyObjectSignature,
} from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { createNobleCrypto } from "../../src/adapters/crypto-noble/index.ts";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import { createSqliteStore } from "../../src/adapters/sqlite/index.ts";
import { buildOp } from "../../src/app/build-op.ts";
import { commitOps } from "../../src/app/commit.ts";
import { draftSyncIdentity, repairBootstrapOps, type SyncIdentityDeps } from "../../src/app/sync-identity.ts";
import { parseOpParts } from "../../src/core/op/schemas.ts";
import type { KeyEpochStructure } from "../../src/core/op/types.ts";
import type { SealedOp } from "../../src/core/ports/crypto.ts";
import type { Store } from "../../src/core/ports/index.ts";
import { buildTrustedDevices } from "../../src/core/trust.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { FakeClock } from "../support/fake-clock.ts";
import { useTempDirs } from "../support/temp-dir.ts";

const json = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));

/** Every run of four consecutive words of `phrase` (the whole phrase contains them all). */
function runsOfFour(phrase: string): string[] {
  const words = phrase.split(" ");
  return words.slice(0, words.length - 3).map((_, i) => words.slice(i, i + 4).join(" "));
}

/** Files under `dir` that hold any run, also as a JSON array or one word per line. */
async function filesHolding(dir: string, runs: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const text = (await readFile(path)).toString("latin1").toLowerCase().replace(/[^a-z]+/g, " ");
    if (runs.some((run) => text.includes(run))) found.push(path);
  }
  return found;
}

describe("the first-device sync identity", () => {
  const makeDir = useTempDirs();

  async function setUp(store: Store = createMemoryStore()) {
    const home = join(await makeDir(), "h");
    const device = await loadOrCreateDeviceIdentity(factaPaths({ FACTA_HOME: home }));
    const crypto = createNobleCrypto({ factaHome: home });
    const clock = new FakeClock(Date.UTC(2026, 0, 1));
    const deps: SyncIdentityDeps = { crypto, store, clock, device };
    return { home, deps, crypto, store, device };
  }

  async function committed() {
    const world = await setUp();
    const draft = draftSyncIdentity(world.deps, { deviceName: "test laptop" });
    const result = await draft.commit();
    const bootstrap = world.crypto.pendingBootstrap();
    const [add, epoch] = bootstrap?.ops ?? [];
    if (bootstrap === null || add === undefined || epoch === undefined) throw new Error("no bootstrap");
    return { ...world, draft, result, bootstrap, add, epoch };
  }

  const openStructure = (crypto: SyncIdentityDeps["crypto"], op: SealedOp, allowClear: boolean): unknown =>
    json(crypto.open({ opId: op.header.opId, part: "structure", blob: op.structure, allowClear }));

  it("drafts a 24-word phrase and three distinct positions, writing nothing", async () => {
    const { deps, home, crypto } = await setUp();
    const before = await readFile(join(home, "keys", "device.json"), "utf8");
    const draft = draftSyncIdentity(deps, { deviceName: "test laptop" });
    expect(crypto.recovery.isValidPhrase(draft.phrase)).toBe(true);
    expect(new Set(draft.confirmPositions).size).toBe(3);
    expect(draft.confirmPositions.every((n) => Number.isInteger(n) && n >= 1 && n <= 24)).toBe(true);
    expect(await readFile(join(home, "keys", "device.json"), "utf8")).toBe(before);
    expect((await deps.store.ops.groupOps()).length).toBe(0);
  });

  it("stamps the bootstrap ops before the ops already written, so a relay takes those afterwards", async () => {
    const world = await setUp();
    const early = buildOp(world.deps, { type: "group-setting/v1", key: "history", value: "keep" }, null);
    await commitOps(world.store, [early]);
    await draftSyncIdentity(world.deps, { deviceName: "test laptop" }).commit();
    const hlcs = (world.crypto.pendingBootstrap()?.ops ?? []).map((op) => op.header.hlc);
    expect(hlcs).toHaveLength(2);
    expect(hlcs[0]! < hlcs[1]!).toBe(true);
    expect(hlcs[1]! < early.hlc).toBe(true);
  });

  it("draws positions from the clock's random bytes, skipping biased and repeated ones", async () => {
    const { deps } = await setUp();
    const bytes = [240, 255, 23, 47, 0, 24, 1];
    deps.clock.randomBytes = () => Uint8Array.of(bytes.shift() ?? 9);
    expect(draftSyncIdentity(deps, { deviceName: "d" }).confirmPositions).toEqual([1, 2, 24]);
  });

  it("leaves nothing behind when discarded", async () => {
    const { deps, crypto } = await setUp();
    const draft = draftSyncIdentity(deps, { deviceName: "test laptop" });
    draft.discard();
    await expect(draft.commit()).rejects.toThrow(/discarded/);
    expect(crypto.group()).toBeNull();
    expect(crypto.pendingBootstrap()).toBeNull();
    expect(await deps.store.ops.groupOps()).toEqual([]);
  });

  it("signs a DeviceAdd with the recovery key and a KeyEpoch with the device", async () => {
    const { result, device, crypto, add, epoch, bootstrap } = await committed();
    const recoveryKey = crypto.group()?.recovery.signPublicKey as string;
    expect(result).toEqual(device);
    expect(verifyHeaderSignature(add.header)).toBe(true);
    expect(add.header).toMatchObject({
      trustType: "device-add",
      deviceId: device.deviceId,
      subjectKey: device.deviceId,
      signerKey: recoveryKey,
      syncGroupId: device.syncGroupId,
    });
    expect(verifyHeaderSignature(epoch.header)).toBe(true);
    expect(epoch.header).toMatchObject({ trustType: "key-epoch", signerKey: device.deviceId });
    expect(epoch.header.subjectKey).toBeUndefined();
    for (const op of [add, epoch]) {
      expect(op.header.structureHash).toBe(crypto.hash(op.structure));
      expect(op.header.contentHash).toBe(crypto.hash(op.content));
    }
    expect(replayTrust({ recoveryKey }, [add.header, epoch.header])).toMatchObject({
      trusted: [device.deviceId],
      ignored: [],
    });
    expect(GroupGenesisSchema.parse(bootstrap.genesis).syncGroupId).toBe(device.syncGroupId);
    expect(verifyObjectSignature(bootstrap.genesis, recoveryKey)).toBe(true);
  });

  it("seals the DeviceAdd and leaves the KeyEpoch readable without its epoch key", async () => {
    const { crypto, add, epoch, device } = await committed();
    expect(add.structure[0]).toBe(0x01);
    expect(add.content[0]).toBe(0x01);
    expect(epoch.structure[0]).toBe(0x00);
    expect(epoch.content[0]).toBe(0x00);
    expect(openStructure(crypto, add, false)).toEqual({
      type: "device-add/v1",
      key: device.deviceId,
      kemPublicKey: crypto.device().kemPublicKey,
      name: "test laptop",
    });
    expect(json(crypto.open({ opId: add.header.opId, part: "content", blob: add.content }))).toBeNull();
  });

  it("appends both ops to the Store, matching their headers", async () => {
    const { store, add, epoch, crypto, device } = await committed();
    const ops = await store.ops.groupOps();
    expect(ops.map((op) => op.opId)).toEqual([add.header.opId, epoch.header.opId]);
    expect(ops.map((op) => [op.hlc, op.deviceId, op.content])).toEqual([
      [add.header.hlc, device.deviceId, null],
      [epoch.header.hlc, device.deviceId, null],
    ]);
    const recoveryKey = crypto.group()?.recovery.signPublicKey as string;
    expect(ops[0]?.signerKey).toBe(recoveryKey);
    expect(ops[1]?.signerKey).toBeUndefined();
    expect(buildTrustedDevices(ops, recoveryKey).trusted).toEqual([device.deviceId]);
  });

  it("wraps the epoch key to the device and to the recovery key", async () => {
    const { crypto, epoch, add, device, draft } = await committed();
    const structure = openStructure(crypto, epoch, true) as KeyEpochStructure;
    expect(parseOpParts(epoch.header, structure, null).ok).toBe(true);
    const recoveryKey = crypto.group()?.recovery.signPublicKey;
    expect(structure.wrappedKeys.map((k) => k.recipient)).toEqual([device.deviceId, recoveryKey]);
    expect(crypto.currentEpochId()).toBe(structure.epochId);

    // A machine that has only the phrase recovers the epoch key and reads the DeviceAdd.
    const other = await setUp();
    const session = other.crypto.recovery.open(draft.phrase);
    await session.unwrapKey(structure.epochId, structure.wrappedKeys[1]?.wrapped as string);
    session.dispose();
    expect(openStructure(other.crypto, add, false)).toMatchObject({ type: "device-add/v1" });
    await crypto.unwrapKey(structure.epochId, structure.wrappedKeys[0]?.wrapped as string);
  });

  it("refuses to draft twice", async () => {
    const { deps } = await committed();
    expect(() => draftSyncIdentity(deps, { deviceName: "d" })).toThrow(/already exist/);
  });

  it("re-appends the bootstrap ops when the Store write failed", async () => {
    const real = createMemoryStore();
    let failing = true;
    const store: Store = { ...real, transact: (fn) => (failing ? Promise.reject(new Error("disk full")) : real.transact(fn)) };
    const { deps, crypto } = await setUp(store);
    await expect(draftSyncIdentity(deps, { deviceName: "d" }).commit()).rejects.toThrow("disk full");
    expect(crypto.pendingBootstrap()?.ops).toHaveLength(2);
    expect(await real.ops.groupOps()).toEqual([]);
    failing = false;
    expect(await repairBootstrapOps(deps)).toBe("repaired");
    const ops = await real.ops.groupOps();
    expect(ops.map((op) => op.structure.type)).toEqual(["device-add/v1", "key-epoch/v1"]);
    expect(ops[0]?.signerKey).toBe(crypto.group()?.recovery.signPublicKey);
    expect(await repairBootstrapOps(deps)).toBe("ok");
    expect(await real.ops.groupOps()).toEqual(ops);
  });

  it("has nothing to repair without an identity or once the bootstrap is cleared", async () => {
    expect(await repairBootstrapOps((await setUp()).deps)).toBe("no-identity");
    const { deps, crypto } = await committed();
    await crypto.clearBootstrap();
    expect(await repairBootstrapOps({ ...deps, store: createMemoryStore() })).toBe("ok");
  });

  it("never writes the phrase under FACTA_HOME", async () => {
    const home = join(await makeDir(), "h");
    await mkdir(home, { recursive: true });
    const device = await loadOrCreateDeviceIdentity(factaPaths({ FACTA_HOME: home }));
    const store = await createSqliteStore({ path: join(home, "facta.db") });
    const crypto = createNobleCrypto({ factaHome: home });
    const draft = draftSyncIdentity({ crypto, store, device, clock: new FakeClock(1000) }, { deviceName: "d" });
    await draft.commit();
    await store.close();
    const runs = runsOfFour(draft.phrase);
    expect(await filesHolding(home, runs)).toEqual([]);
    // The search itself works: a planted run is found.
    const planted = join(home, "planted.json");
    await writeFile(planted, JSON.stringify(draft.phrase.split(" ").slice(5, 9)));
    expect(await filesHolding(home, runs)).toEqual([planted]);
  });
});
