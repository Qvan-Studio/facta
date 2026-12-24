import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { b64uEncode } from "@qvan-studio/facta-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNobleCrypto } from "../../../src/adapters/crypto-noble/index.ts";
import { updateKeyFile } from "../../../src/adapters/crypto-noble/key-file.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { homeDir, keyFilePath, readKeys, writeKeys } from "./support.ts";

/* How the key file is written: under keys/device.lock, by rename. */

/** Runs just before a rename, to play another process or a failing disk. */
const hooks = vi.hoisted(() => ({
  rename: null as ((from: string, to: string) => void) | null,
  write: null as ((path: string, data: unknown) => void) | null,
}));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      hooks.rename?.(from, to);
      real.renameSync(from, to);
    },
    writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => {
      hooks.write?.(String(args[0]), args[1]);
      real.writeFileSync(...args);
    },
  };
});

const SEED = new Uint8Array(32).fill(0x05);
const FOREIGN = "f".repeat(32);
const WRITER = fileURLToPath(new URL("./epoch-writer.ts", import.meta.url));
/** Holds the lock for 200 ms, then says whether the key file changed while it did. */
const HOLDER = `
const fs = require("node:fs");
const [lock, file] = process.argv.slice(1);
const before = fs.readFileSync(file, "utf8");
fs.writeFileSync(lock, "${FOREIGN}", { flag: "wx" });
process.stdout.write("held\\n");
setTimeout(() => {
  process.stdout.write(fs.readFileSync(file, "utf8") === before ? "untouched" : "changed");
  fs.rmSync(lock);
}, 200);
`;

function start(args: readonly string[]) {
  const child = spawn(process.execPath, [...args], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  const waiting: (() => void)[] = [];
  child.stdout.on("data", (chunk) => {
    out += String(chunk);
    for (const wake of waiting.splice(0)) wake();
  });
  child.stderr.on("data", (chunk) => (err += String(chunk)));
  const ended = new Promise<string>((resolve, reject) => {
    child.on("close", (code) => {
      for (const wake of waiting.splice(0)) wake();
      if (code === 0) resolve(out);
      else reject(new Error(`child exited ${code}: ${err}`));
    });
  });
  const firstLine = async (): Promise<void> => {
    while (!out.includes("\n")) {
      if (child.exitCode !== null) await ended;
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  };
  return { child, ended, firstLine };
}

describe("writing the key file", () => {
  const makeDir = useTempDirs();
  afterEach(() => {
    hooks.rename = null;
    hooks.write = null;
  });
  /** A home whose key file already has the KEM key and, so that epochs can be made, a sync group. */
  const fresh = async (): Promise<string> => {
    const home = await homeDir(makeDir);
    const recovery = {
      signPublicKey: b64uEncode(new Uint8Array(32).fill(1)),
      kemPublicKey: b64uEncode(new Uint8Array(1216).fill(2)),
    };
    await writeKeys(home, SEED, { group: { syncGroupId: b64uEncode(new Uint8Array(16).fill(7)), recovery } });
    createNobleCrypto({ factaHome: home });
    return home;
  };
  const lockPath = (home: string): string => join(home, "keys", "device.lock");
  const epochIds = async (home: string): Promise<string[]> =>
    ((await readKeys(home)).epochs ?? []).map((e: { epochId: string }) => e.epochId);
  const staleLock = async (home: string): Promise<void> => {
    await writeFile(lockPath(home), "a".repeat(32));
    const old = new Date(Date.now() - 31_000);
    await utimes(lockPath(home), old, old);
  };

  it("waits for a lock another process holds, then writes", async () => {
    const home = await fresh();
    const crypto = createNobleCrypto({ factaHome: home });
    const holder = start(["-e", HOLDER, lockPath(home), keyFilePath(home)]);
    await holder.firstLine();
    const id = await crypto.createEpoch(); // blocks this thread until the holder lets go
    expect(await holder.ended).toBe("held\nuntouched");
    expect(await epochIds(home)).toEqual([id]);
  });

  it("loses no epoch when several processes add them at once", async () => {
    const home = await fresh();
    const writers = Array.from({ length: 5 }, () =>
      start(["--experimental-transform-types", "--conditions=facta-source", WRITER, home, "8"]),
    );
    await Promise.all(writers.map((writer) => writer.firstLine()));
    for (const writer of writers) writer.child.stdin.end("go\n");
    const made = await Promise.all(
      writers.map(async (writer) => JSON.parse((await writer.ended).split("\n")[1] as string) as string[]),
    );
    expect(made.flat()).toHaveLength(40);
    expect((await epochIds(home)).sort()).toEqual(made.flat().sort());
  }, 30_000);

  it.skipIf(process.platform === "win32")("replaces the file rather than writing into it", async () => {
    const home = await fresh();
    const before = (await stat(keyFilePath(home))).ino;
    await createNobleCrypto({ factaHome: home }).createEpoch();
    expect((await stat(keyFilePath(home))).ino).not.toBe(before);
  });

  it("leaves the old content byte for byte when the rename fails", async () => {
    const home = await fresh();
    const crypto = createNobleCrypto({ factaHome: home });
    const before = await readFile(keyFilePath(home), "utf8");
    hooks.rename = (_from, to) => {
      if (to === keyFilePath(home)) throw new Error("made-up disk failure");
    };
    await expect(crypto.createEpoch()).rejects.toThrow("made-up disk failure");
    expect(await readFile(keyFilePath(home), "utf8")).toBe(before);
    expect(await readdir(join(home, "keys"))).toEqual(["device.json"]);
  });

  it("puts a random token in the lock, a new one each time", async () => {
    const home = await fresh();
    const tokens: string[] = [];
    for (let i = 0; i < 2; i++) {
      updateKeyFile(home, () => {
        tokens.push(readFileSync(lockPath(home), "utf8"));
        return null;
      });
    }
    expect(tokens.every((token) => /^[0-9a-f]{32}$/.test(token))).toBe(true);
    expect(tokens[0]).not.toBe(tokens[1]);
  });

  it("releases only its own lock", async () => {
    const home = await fresh();
    updateKeyFile(home, () => {
      writeFileSync(lockPath(home), FOREIGN); // taken over while this writer was stalled
      return null;
    });
    expect(await readFile(lockPath(home), "utf8")).toBe(FOREIGN);
  });

  it("puts back a lock that replaced the stale one before it could be moved", async () => {
    const home = await fresh();
    await staleLock(home);
    const lock = lockPath(home);
    let raced = false;
    const seenWaiting: (string | null)[] = [];
    hooks.rename = (from) => {
      if (from !== lock || raced) return;
      raced = true;
      rmSync(lock); // another waiter broke the stale lock first and took its own
      writeFileSync(lock, FOREIGN);
    };
    hooks.write = (path, data) => {
      if (path !== lock || !raced || data === FOREIGN || seenWaiting.length > 0) return;
      seenWaiting.push(existsSync(lock) ? readFileSync(lock, "utf8") : null);
      rmSync(lock, { force: true }); // the other writer finishes
    };
    updateKeyFile(home, () => null);
    expect(seenWaiting).toEqual([FOREIGN]);
    expect(await readdir(join(home, "keys"))).toEqual(["device.json"]);
  });
});
