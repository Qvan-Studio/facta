import { chmod, mkdir, readdir, readFile, rename, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { b64uEncode } from "@qvan-studio/facta-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeyFileError } from "../../../src/adapters/crypto-noble/errors.ts";
import { createNobleCrypto } from "../../../src/adapters/crypto-noble/index.ts";
import { xwingKeygen } from "../../../src/adapters/crypto-noble/primitives.ts";
import { loadOrCreateDeviceIdentity } from "../../../src/home/identity.ts";
import { factaPaths } from "../../../src/home/paths.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { homeDir, keyFilePath, readKeys, writeKeys } from "./support.ts";

const posix = process.platform !== "win32";
const SEED = new Uint8Array(32).fill(0x05);

const keyFileCode = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    if (error instanceof KeyFileError) return error.code;
    throw error;
  }
  return "did not throw";
};
const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

describe("the key file", () => {
  const makeDir = useTempDirs();
  afterEach(() => vi.restoreAllMocks());
  const fresh = async (extra: object = {}): Promise<string> => {
    const home = await homeDir(makeDir);
    await writeKeys(home, SEED, extra);
    return home;
  };
  const open = (factaHome: string) => createNobleCrypto({ factaHome });

  it("keeps the device key and group id of a file #20 created, and adds the KEM key", async () => {
    const home = await homeDir(makeDir);
    const identity = await loadOrCreateDeviceIdentity(factaPaths({ FACTA_HOME: home }));
    const before = await readKeys(home);
    const crypto = open(home);
    const after = await readKeys(home);
    expect(after.device.deviceId).toBe(before.device.deviceId);
    expect(after.device.signSeed).toBe(before.device.signSeed);
    expect(after.device.createdAtMs).toBe(before.device.createdAtMs);
    expect(after.group).toEqual(before.group);
    expect(crypto.device().deviceId).toBe(identity.deviceId);
    const kem = xwingKeygen(Buffer.from(after.device.kemSeed as string, "base64url"));
    expect(after.device.kemPublicKey).toBe(b64uEncode(kem.publicKey));
    expect(crypto.device().kemPublicKey).toBe(after.device.kemPublicKey);
    expect(crypto.group()).toBeNull();
    // #20 still reads the longer file as the same device.
    expect(await loadOrCreateDeviceIdentity(factaPaths({ FACTA_HOME: home }))).toEqual(identity);
  });

  it("writes the KEM key once and keeps unknown keys", async () => {
    const home = await fresh({ later: { field: 1 } });
    const first = open(home).device();
    const text = await readFile(keyFilePath(home), "utf8");
    expect(open(home).device()).toEqual(first);
    expect(await readFile(keyFilePath(home), "utf8")).toBe(text);
    expect((await readKeys(home)).later).toEqual({ field: 1 });
  });

  it("never creates a device key", async () => {
    const home = await homeDir(makeDir);
    expect(keyFileCode(() => open(home))).toBe("missing");
    await mkdir(join(home, "keys"), { recursive: true });
    expect(keyFileCode(() => open(home))).toBe("missing");
    expect(await readdir(join(home, "keys"))).toEqual([]);
  });

  it.skipIf(!posix)("writes mode 0600 inside a 0700 directory", async () => {
    const home = await fresh();
    await chmod(join(home, "keys"), 0o755);
    open(home);
    expect(await mode(keyFilePath(home))).toBe(0o600);
    expect(await mode(join(home, "keys"))).toBe(0o700);
  });

  it.skipIf(!posix).each([0o640, 0o604, 0o620, 0o601])("refuses a file with mode %o", async (bits) => {
    const home = await fresh();
    await chmod(keyFilePath(home), bits);
    expect(keyFileCode(() => open(home))).toBe("insecure-permissions");
    expect(() => open(home)).toThrow(`chmod 600 ${keyFilePath(home)}`);
  });

  it.skipIf(!posix)("refuses a symbolic link in place of the key file", async () => {
    const home = await fresh();
    const real = join(home, "keys", "real.json");
    await rename(keyFilePath(home), real);
    await symlink(real, keyFilePath(home));
    expect(keyFileCode(() => open(home))).toBe("corrupt");
  });

  it("does not quote the file in the error for bad JSON", async () => {
    const home = await fresh();
    await writeFile(keyFilePath(home), '{"signSeed": "made-up-secret" oops');
    expect(() => open(home)).toThrow(`${keyFilePath(home)} is corrupt`);
    expect(() => open(home)).not.toThrow(/made-up-secret/);
  });

  it.each([
    ["is not JSON", "{"],
    ["has another format", JSON.stringify({ format: "other", version: 1 })],
  ])("calls a file that %s corrupt", async (_name, text) => {
    const home = await fresh();
    await writeFile(keyFilePath(home), text);
    expect(keyFileCode(() => open(home))).toBe("corrupt");
  });

  it("refuses a device id or KEM key that its seed does not derive", async () => {
    const home = await fresh();
    open(home);
    const good = await readKeys(home);
    const other = b64uEncode(new Uint8Array(32).fill(0x09));
    for (const device of [
      { ...good.device, deviceId: other },
      { ...good.device, kemSeed: other },
      { ...good.device, kemPublicKey: undefined },
    ]) {
      await writeFile(keyFilePath(home), JSON.stringify({ ...good, device }));
      expect(keyFileCode(() => open(home))).toBe("corrupt");
    }
  });

  it("refuses a current epoch it has no key for", async () => {
    const home = await fresh({ currentEpochId: "01900000-0000-7000-8000-0000000000e1" });
    expect(keyFileCode(() => open(home))).toBe("corrupt");
  });

  it("ignores a temp file left by a crash and removes it on the next write", async () => {
    const home = await fresh();
    const leftover = join(home, "keys", "device.json.tmp-0123456789ab");
    await writeFile(leftover, "half a fi", { mode: 0o600 });
    open(home);
    expect(await readdir(join(home, "keys"))).toEqual(["device.json"]);
  });

  it("breaks a lock older than 30 seconds", async () => {
    const home = await fresh();
    const lock = join(home, "keys", "device.lock");
    await writeFile(lock, "");
    const old = new Date(Date.now() - 31_000);
    await utimes(lock, old, old);
    open(home);
    expect(await readdir(join(home, "keys"))).toEqual(["device.json"]);
  });

  /** Another process writes a sync group into the file; returns what was written. */
  const joinElsewhere = async (home: string) => {
    const changed = await readKeys(home);
    const syncGroupId = b64uEncode(new Uint8Array(16).fill(0x08));
    const recovery = {
      signPublicKey: b64uEncode(new Uint8Array(32).fill(1)),
      kemPublicKey: b64uEncode(new Uint8Array(1216).fill(2)),
    };
    await writeFile(keyFilePath(home), JSON.stringify({ ...changed, group: { syncGroupId, recovery } }));
    return { syncGroupId, recovery };
  };

  it("re-reads a file another process changed, looking at most once a second", async () => {
    const home = await fresh();
    let tick = 0;
    vi.spyOn(performance, "now").mockImplementation(() => tick);
    const crypto = open(home);
    const written = await joinElsewhere(home);
    tick = 999;
    expect(crypto.group()).toBeNull(); // not looked at again yet
    tick = 1000;
    expect(crypto.group()).toEqual(written);
  });

  it("keeps looking when the system clock steps back", async () => {
    const home = await fresh();
    let tick = 0;
    let wall = 10_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => tick);
    const crypto = createNobleCrypto({ factaHome: home, now: () => wall });
    const written = await joinElsewhere(home);
    wall -= 3_600_000;
    tick = 1000;
    expect(crypto.group()).toEqual(written);
  });
});
