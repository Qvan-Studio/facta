import { ed25519 } from "@noble/curves/ed25519.js";
import { randomBytes } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { FactaPaths } from "./paths.ts";
import { assertPrivateFile, ensurePrivateDir, writeFileAtomic } from "./secure-fs.ts";

/*
 * The device identity: an Ed25519 signing key and the sync group id, in keys/device.json (#29 owns
 * the format and adds fields; this module never rewrites an existing file). Only deviceId and
 * syncGroupId leave this module. The seed is kept out of logs and errors.
 */

export interface DeviceIdentity {
  deviceId: string; // b64url(ed25519 public key), 43 chars
  syncGroupId: string; // b64url(16 random bytes), 22 chars
}

const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 20;
const LOCK_WAIT_MS = 15_000;
const LOCK_TOKEN_BYTES = 16;
const SEED_BYTES = 32;
const GROUP_BYTES = 16;
const CORRUPT = "keys/device.json is corrupt";

const KeyFileSchema = z.looseObject({
  format: z.literal("facta-keys"),
  version: z.number().int().min(1),
  device: z.looseObject({
    deviceId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    signSeed: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    createdAtMs: z.number().int().nonnegative(),
  }),
  group: z.looseObject({ syncGroupId: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }),
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** Parses and verifies a key file; the deviceId must equal the public key of the seed. */
function parseKeyFile(text: string): DeviceIdentity {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(CORRUPT);
  }
  const parsed = KeyFileSchema.safeParse(json);
  if (!parsed.success) throw new Error(CORRUPT);
  const { device, group } = parsed.data;
  const derived = Buffer.from(ed25519.getPublicKey(Buffer.from(device.signSeed, "base64url"))).toString("base64url");
  if (derived !== device.deviceId) throw new Error(CORRUPT);
  return { deviceId: device.deviceId, syncGroupId: group.syncGroupId };
}

async function readExisting(paths: FactaPaths): Promise<DeviceIdentity | null> {
  let text: string;
  try {
    await assertPrivateFile(paths.deviceKeys); // POSIX only: the check is skipped on Windows (profile ACL)
    text = await readFile(paths.deviceKeys, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  return parseKeyFile(text);
}

function newKeyFile(): string {
  const seed = ed25519.utils.randomSecretKey();
  const file = {
    format: "facta-keys",
    version: 1,
    device: {
      deviceId: Buffer.from(ed25519.getPublicKey(seed)).toString("base64url"),
      signSeed: Buffer.from(seed.subarray(0, SEED_BYTES)).toString("base64url"),
      createdAtMs: Date.now(),
    },
    group: { syncGroupId: Buffer.from(crypto.getRandomValues(new Uint8Array(GROUP_BYTES))).toString("base64url") },
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

const lockSeen = async (path: string): Promise<{ token: string; mtimeMs: number }> => ({
  mtimeMs: (await stat(path)).mtimeMs,
  token: await readFile(path, "utf8"),
});

/**
 * Removes a lock left by a crash. It is moved aside first and compared with the one seen as stale:
 * another waiter may have broken that one already and taken its own, which is then put back.
 */
async function breakStaleLock(lockPath: string): Promise<void> {
  const stale = await lockSeen(lockPath);
  if (Date.now() - stale.mtimeMs <= LOCK_STALE_MS) return;
  const aside = `${lockPath}.stale-${randomBytes(6).toString("hex")}`;
  await rename(lockPath, aside);
  try {
    const moved = await lockSeen(aside);
    if (moved.token !== stale.token || moved.mtimeMs !== stale.mtimeMs) {
      await writeFile(lockPath, moved.token, { flag: "wx", mode: 0o600 }); // fails rather than replace a newer one
    }
  } finally {
    await rm(aside, { force: true });
  }
}

/**
 * Takes keys/device.lock (flag `wx`) and returns the token written into it; a lock older than 30 s
 * is stale. adapters/crypto-noble/key-file.ts has the same protocol: change both together.
 */
async function acquireLock(lockPath: string): Promise<string> {
  const token = randomBytes(LOCK_TOKEN_BYTES).toString("hex");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await writeFile(lockPath, token, { flag: "wx", mode: 0o600 });
      return token;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    try {
      await breakStaleLock(lockPath);
    } catch {
      // The lock was released or replaced while we looked at it; try again.
    }
    if (Date.now() > deadline) throw new Error("Timed out waiting for keys/device.lock");
    await sleep(LOCK_POLL_MS);
  }
}

/** Removes the lock only while it is still ours: one held past 30 s may have been taken over. */
async function releaseLock(lockPath: string, token: string): Promise<void> {
  try {
    if ((await readFile(lockPath, "utf8")) === token) await rm(lockPath, { force: true });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

/** Loads the identity, creating keys/device.json once if it is missing. Safe to race with `init`. */
export async function loadOrCreateDeviceIdentity(paths: FactaPaths): Promise<DeviceIdentity> {
  await ensurePrivateDir(paths.keysDir);
  const existing = await readExisting(paths);
  if (existing !== null) return existing;
  const lockPath = join(paths.keysDir, "device.lock");
  const token = await acquireLock(lockPath);
  try {
    const raced = await readExisting(paths);
    if (raced !== null) return raced;
    await writeFileAtomic(paths.deviceKeys, newKeyFile());
    const created = await readExisting(paths);
    if (created === null) throw new Error(CORRUPT);
    return created;
  } finally {
    await releaseLock(lockPath, token);
  }
}
