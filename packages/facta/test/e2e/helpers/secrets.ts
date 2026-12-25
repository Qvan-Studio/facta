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
  retiring: z.looseObject({ signSeed: key }).optional(),
  epochs: z.array(z.looseObject({ key })).default([]), // a device that has not joined a group has none
});

/** Every secret in `keys/device.json`: the device's seeds and each epoch key. */
export async function secretKeys(home: string): Promise<Uint8Array[]> {
  const { device, retiring, epochs } = KeyFileSchema.parse(JSON.parse(await readFile(join(home, "keys/device.json"), "utf8")));
  const texts = [device.signSeed, device.kemSeed, retiring?.signSeed, ...epochs.map((epoch) => epoch.key)];
  return texts.filter((text) => text !== undefined).map((text) => {
    const bytes = Buffer.from(text, "base64url");
    if (bytes.length !== KEY_BYTES) throw new Error("a key in keys/device.json is not 32 bytes");
    return bytes;
  });
}

/** Copies the logs that hold no memory text and no key, and the last status of each home. Never anything else. */
export async function saveArtifacts(o: {
  readonly dir: string;
  readonly replicas: readonly Replica[];
  readonly relayLog: string;
  readonly needles: readonly Uint8Array[];
}): Promise<void> {
  await mkdir(o.dir, { recursive: true });
  const secrets = await Promise.all(o.replicas.map(({ home }) => secretKeys(home).catch(() => [])));
  const needles = [...o.needles, ...secrets.flat().flatMap(byteVariants)];
  const files = new Map([["relay.log", Buffer.from(o.relayLog)]]);
  for (const { name, home, lastStatus } of o.replicas) {
    files.set(`${name}-daemon.log`, await readFile(join(home, "logs/daemon.log")).catch(() => Buffer.from("no daemon log\n")));
    files.set(`${name}-status.json`, Buffer.from(`${lastStatus()}\n`));
  }
  for (const [name, bytes] of files) {
    const isSafe = findNeedles(bytes, needles).length === 0;
    await writeFile(join(o.dir, name), isSafe ? bytes : "withheld: it holds memory text or a key\n");
  }
}
