import { ed25519 } from "@noble/curves/ed25519.js";
import { chmod, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { useTempDirs } from "../support/temp-dir.ts";

const posix = process.platform !== "win32";
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

describe("loadOrCreateDeviceIdentity", () => {
  const makeDir = useTempDirs();
  const pathsIn = async () => factaPaths({ FACTA_HOME: await makeDir() });
  const readFileJson = async (path: string): Promise<Record<string, any>> => JSON.parse(await readFile(path, "utf8"));

  it("creates keys/device.json with a deviceId derived from the seed", async () => {
    const paths = await pathsIn();
    const identity = await loadOrCreateDeviceIdentity(paths);
    expect(identity.deviceId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(identity.syncGroupId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const file = await readFileJson(paths.deviceKeys);
    expect(file).toMatchObject({ format: "facta-keys", version: 1 });
    const seed = Buffer.from(file.device.signSeed, "base64url");
    expect(b64(ed25519.getPublicKey(seed))).toBe(identity.deviceId);
    expect(file.device.deviceId).toBe(identity.deviceId);
    expect(file.group.syncGroupId).toBe(identity.syncGroupId);
    expect(Number.isInteger(file.device.createdAtMs)).toBe(true);
    if (posix) {
      expect((await stat(paths.deviceKeys)).mode & 0o777).toBe(0o600);
      expect((await stat(paths.keysDir)).mode & 0o777).toBe(0o700);
    }
  });

  it("returns only deviceId and syncGroupId", async () => {
    const identity = await loadOrCreateDeviceIdentity(await pathsIn());
    expect(Object.keys(identity).sort()).toEqual(["deviceId", "syncGroupId"]);
  });

  it("reuses the identity and leaves the file bytes unchanged", async () => {
    const paths = await pathsIn();
    const first = await loadOrCreateDeviceIdentity(paths);
    const bytes = await readFile(paths.deviceKeys);
    expect(await loadOrCreateDeviceIdentity(paths)).toEqual(first);
    expect((await readFile(paths.deviceKeys)).equals(bytes)).toBe(true);
  });

  it("creates one file for concurrent callers and leaves no lock or temp file", async () => {
    const paths = await pathsIn();
    const results = await Promise.all(Array.from({ length: 6 }, () => loadOrCreateDeviceIdentity(paths)));
    expect(new Set(results.map((r) => r.deviceId)).size).toBe(1);
    expect(await readdir(paths.keysDir)).toEqual(["device.json"]);
  });

  it("keeps fields a later format version adds", async () => {
    const paths = await pathsIn();
    const identity = await loadOrCreateDeviceIdentity(paths);
    const file = await readFileJson(paths.deviceKeys);
    file.kem = { publicKey: "AAAA" };
    file.group.epoch = 3;
    await writeFile(paths.deviceKeys, JSON.stringify(file), { mode: 0o600 });
    expect(await loadOrCreateDeviceIdentity(paths)).toEqual(identity);
    expect(await readFileJson(paths.deviceKeys)).toMatchObject({ kem: { publicKey: "AAAA" }, group: { epoch: 3 } });
  });

  it("fails with 'corrupt' when the deviceId does not match the seed, without leaking the seed", async () => {
    const paths = await pathsIn();
    await loadOrCreateDeviceIdentity(paths);
    const file = await readFileJson(paths.deviceKeys);
    const seed: string = file.device.signSeed;
    file.device.deviceId = b64(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
    await writeFile(paths.deviceKeys, JSON.stringify(file), { mode: 0o600 });
    const error = (await loadOrCreateDeviceIdentity(paths).then(() => undefined, (e: unknown) => e)) as Error;
    expect(error.message).toBe("keys/device.json is corrupt");
    expect(error.message).not.toContain(seed);
  });

  it("fails with 'corrupt' for a malformed file", async () => {
    const paths = await pathsIn();
    await loadOrCreateDeviceIdentity(paths);
    await writeFile(paths.deviceKeys, JSON.stringify({ format: "facta-keys", version: 1 }), { mode: 0o600 });
    await expect(loadOrCreateDeviceIdentity(paths)).rejects.toThrow("keys/device.json is corrupt");
    await writeFile(paths.deviceKeys, "{nope", { mode: 0o600 });
    await expect(loadOrCreateDeviceIdentity(paths)).rejects.toThrow("keys/device.json is corrupt");
  });

  it.runIf(posix)("refuses a key file that group or others can read", async () => {
    const paths = await pathsIn();
    await loadOrCreateDeviceIdentity(paths);
    await chmod(paths.deviceKeys, 0o644);
    await expect(loadOrCreateDeviceIdentity(paths)).rejects.toThrow(/permissions/);
  });

  it("takes over a lock older than 30 seconds", async () => {
    const paths = await pathsIn();
    await loadOrCreateDeviceIdentity(paths); // creates keys/
    await (await import("node:fs/promises")).rm(paths.deviceKeys);
    const lock = join(paths.keysDir, "device.lock");
    await writeFile(lock, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    const identity = await loadOrCreateDeviceIdentity(paths);
    expect(identity.deviceId).toHaveLength(43);
    expect(await readdir(paths.keysDir)).toEqual(["device.json"]);
  });
});
