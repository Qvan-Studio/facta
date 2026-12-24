import { readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { useTempDirs } from "../support/temp-dir.ts";

/* keys/device.lock as home/identity.ts takes it; adapters/crypto-noble shares it. */

/** Run around the real calls, to play another process. */
const hooks = vi.hoisted(() => ({
  beforeRename: null as ((from: string) => Promise<void>) | null,
  afterWrite: null as (() => Promise<void>) | null,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      await hooks.beforeRename?.(from);
      await real.rename(from, to);
      if (to.endsWith("device.json")) await hooks.afterWrite?.();
    },
  };
});

const FOREIGN = "f".repeat(32);

describe("the device lock", () => {
  const makeDir = useTempDirs();
  afterEach(() => {
    hooks.beforeRename = null;
    hooks.afterWrite = null;
  });
  const setUp = async () => {
    const paths = factaPaths({ FACTA_HOME: await makeDir() });
    await loadOrCreateDeviceIdentity(paths); // creates keys/
    await rm(paths.deviceKeys);
    return { paths, lock: join(paths.keysDir, "device.lock") };
  };

  it("holds a random token while writing", async () => {
    const { paths, lock } = await setUp();
    let token = "";
    hooks.afterWrite = async () => void (token = await readFile(lock, "utf8"));
    await loadOrCreateDeviceIdentity(paths);
    expect(token).toMatch(/^[0-9a-f]{32}$/);
  });

  it("releases only its own lock", async () => {
    const { paths, lock } = await setUp();
    hooks.afterWrite = () => writeFile(lock, FOREIGN); // taken over while this writer was stalled
    await loadOrCreateDeviceIdentity(paths);
    expect(await readFile(lock, "utf8")).toBe(FOREIGN);
  });

  it("puts back a lock that replaced the stale one before it could be moved", async () => {
    const { paths, lock } = await setUp();
    await writeFile(lock, "a".repeat(32));
    const old = new Date(Date.now() - 31_000);
    await utimes(lock, old, old);
    let raced = false;
    let whileHeld: string[] = [];
    hooks.beforeRename = async (from) => {
      if (from !== lock || raced) return;
      raced = true;
      await rm(lock); // another waiter broke the stale lock first and took its own
      await writeFile(lock, FOREIGN);
      setTimeout(() => {
        void (async () => {
          whileHeld = [await readFile(lock, "utf8").catch(() => "gone"), ...(await readdir(paths.keysDir))];
          await rm(lock, { force: true }); // the other writer finishes
        })();
      }, 150);
    };
    await loadOrCreateDeviceIdentity(paths);
    expect(whileHeld).toEqual([FOREIGN, "device.lock"]); // the lock is back and nothing was written
    expect(await readdir(paths.keysDir)).toEqual(["device.json"]);
  });
});
