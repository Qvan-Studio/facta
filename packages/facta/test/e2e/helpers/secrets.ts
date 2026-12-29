import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Replica } from "./replica.ts";
import { byteVariants, findNeedles } from "./scan-plaintext.ts";

/* The secret keys of a home, and the files a failed run may show. */

const KEY_BYTES = 32;
const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const KeyFileSchema = z.looseObject({
  device: z.looseObject({ signSeed: key, kemSeed: key.optional() }),
  retiring: z.looseObject({ signSeed: key }).nullish(),
  epochs: z.array(z.looseObject({ key })).nullish(), // a device that has not joined a group has none
});

/** Every secret in `keys/device.json`: the device's seeds and each epoch key. */
export async function secretKeys(home: string): Promise<Uint8Array[]> {
  const { device, retiring, epochs } = KeyFileSchema.parse(JSON.parse(await readFile(join(home, "keys/device.json"), "utf8")));
  const texts = [device.signSeed, device.kemSeed, retiring?.signSeed, ...(epochs ?? []).map((epoch) => epoch.key)];
  return texts.filter((text) => text !== undefined).map((text) => {
    const bytes = Buffer.from(text, "base64url");
    if (bytes.length !== KEY_BYTES) throw new Error("a key in keys/device.json is not 32 bytes");
    return bytes;
  });
}

/** A home has no key file when a run failed before `init`. Null: the file is there, but its keys stay unknown. */
async function keysToLookFor(home: string): Promise<Uint8Array[] | null> {
  try {
    return await secretKeys(home);
  } catch (error) {
    // The error is dropped: a parse error can quote the file.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

/** Copies the logs that hold no memory text and no key, and the last status of each home. Never anything else. */
export async function saveArtifacts(o: {
  readonly dir: string;
  readonly replicas: readonly Replica[];
  readonly relayLog: string;
  readonly needles: readonly Uint8Array[];
}): Promise<void> {
  await mkdir(o.dir, { recursive: true });
  const found = await Promise.all(o.replicas.map(({ home }) => keysToLookFor(home)));
  const isEveryKeyKnown = found.every((keys) => keys !== null);
  const needles = [...o.needles, ...found.flatMap((keys) => keys ?? []).flatMap(byteVariants)];
  const files = new Map([["relay.log", Buffer.from(o.relayLog)]]);
  for (const { name, home, lastStatus } of o.replicas) {
    files.set(`${name}-daemon.log`, await readFile(join(home, "logs/daemon.log")).catch(() => Buffer.from("no daemon log\n")));
    files.set(`${name}-status.json`, Buffer.from(`${lastStatus()}\n`));
  }
  const checked = (bytes: Buffer): Buffer | string => {
    if (!isEveryKeyKnown) return "withheld: a key file could not be read, so no file can be checked for keys\n";
    return findNeedles(bytes, needles).length === 0 ? bytes : "withheld: it holds memory text or a key\n";
  };
  for (const [name, bytes] of files) await writeFile(join(o.dir, name), checked(bytes));
}
