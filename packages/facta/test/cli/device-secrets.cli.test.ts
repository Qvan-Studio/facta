import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { b64uDecode } from "@qvan-studio/facta-protocol";
import { describe, expect, it, vi } from "vitest";
import { deriveRecoveryKeys } from "../../src/adapters/crypto-noble/recovery.ts";
import { runDevice } from "../../src/cli/commands/device.ts";
import { runRecovery } from "../../src/cli/commands/recovery.ts";
import { createRelaySetup } from "../../src/cli/wire.ts";
import type { Logger } from "../../src/daemon/log.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import type { FactaPaths } from "../../src/home/paths.ts";
import { testControl } from "../support/daemon-control.ts";
import { terminal } from "../support/pairing-terminal.ts";
import { recoveryTerminal, type RecoveryTerminal } from "../support/recovery-terminal.ts";
import { useRelays } from "../support/relay.ts";
import { enrollIn, startGroupIn, useSyncHomes } from "../support/sync-homes.ts";

/*
 * After remove, reset, rotate and restore: no phrase, no recovery seed and no retired device seed
 * anywhere, and the other seeds and epoch keys only in `keys/device.json`.
 */

// No test may reach this machine's service manager, whatever it forgets to pass.
vi.mock("../../src/cli/service-access.ts", () => ({
  createServiceFor: () => null,
  startInstalledService: async () => false,
}));

interface Stored {
  readonly device: { readonly signSeed: string; readonly kemSeed: string };
  readonly epochs: readonly { readonly key: string }[];
}

const keysOf = async (paths: FactaPaths): Promise<Stored> =>
  JSON.parse(await readFile(paths.deviceKeys, "utf8")) as Stored;

const bytesOf = (text: string): Buffer => Buffer.from(b64uDecode(text) as Uint8Array);

function spellings(secret: Buffer): Buffer[] {
  const spelled = (["base64url", "base64", "hex"] as const).map((as) => Buffer.from(secret.toString(as).replace(/=+$/, "")));
  return [secret, ...spelled];
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

/** Where any of `needles` shows up: a file under `dirs` that `skip` does not excuse, or `printed`. */
async function leaks(needles: readonly Buffer[], dirs: readonly string[], printed: string, skip = (_: string) => false) {
  const files = (await Promise.all(dirs.map(filesUnder))).flat().filter((file) => !skip(file));
  const found: string[] = [];
  for (const file of files) {
    const content = await readFile(file);
    if (needles.some((needle) => content.includes(needle))) found.push(file);
  }
  if (needles.some((needle) => Buffer.from(printed).includes(needle))) found.push("output or log");
  return found;
}

const isKeyFile = (file: string): boolean => file.endsWith(join("keys", "device.json"));

describe("the device commands and secrets", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  it("leaves no phrase, recovery seed or retired seed behind, and keys only in the key file", async () => {
    const relay = await relays();
    const config = { relay: { url: relay.url }, sync: { mode: "manual" } };
    const [a, b, c] = [await home(config), await home(config), await home({ sync: { mode: "manual" } })];
    const old = await startGroupIn(a);
    await enrollIn(a, b);
    await createRelaySetup(a, relay.url).register();
    await loadOrCreateDeviceIdentity(c);
    const logged: string[] = [];
    const log: Logger = {
      debug: (...args) => void logged.push(JSON.stringify(args)),
      info: (...args) => void logged.push(JSON.stringify(args)),
      warn: (...args) => void logged.push(JSON.stringify(args)),
      error: (...args) => void logged.push(JSON.stringify(args)),
      child: () => log,
    };
    await daemon(a, log);
    const bId = (await loadOrCreateDeviceIdentity(b)).deviceId;
    const retired = (await keysOf(a)).device.signSeed;

    const screen = terminal(a, true);
    // "--": an id is random base64url and may start with "-", which would read as an option.
    expect(await runDevice(["remove", "--yes", "--", bId.slice(0, 12)], { ...screen.io, control: testControl(a) })).toBe(0);
    expect(await runDevice(["reset", "--force"], { ...screen.io, control: testControl(a) })).toBe(0);

    const words: string[] = [];
    const rotating: RecoveryTerminal = recoveryTerminal(a, {
      answer: (question) => {
        for (const [, at, word] of rotating.screen.join("").matchAll(/(\d+)\. ([a-z]+)/g)) words[Number(at) - 1] = word as string;
        return words[Number(/Word (\d+)/.exec(question)?.[1]) - 1] ?? "";
      },
    });
    expect(await runRecovery(["rotate"], rotating.io)).toBe(0);
    const phrase = words.join(" ");
    const restoring = recoveryTerminal(c, { answer: (question) => (question.startsWith("Recovery phrase") ? phrase : "n") });
    expect(await runRecovery(["restore", "--relay", relay.url], restoring.io)).toBe(0);

    const printed = [
      ...[screen, rotating, restoring].flatMap((t) => [...t.out, ...t.err, ...t.questions]),
      ...restoring.screen,
      ...logged,
    ].join("\n");
    const dirs = [a.home, b.home, c.home, relay.dataDir];
    const recovery = [old, phrase].flatMap((each) => {
      const { signSeed, kemSeed } = deriveRecoveryKeys(each);
      return [Buffer.from(signSeed), Buffer.from(kemSeed)];
    });
    const never = [Buffer.from(old), Buffer.from(phrase), ...recovery.flatMap(spellings)];
    const keys = await Promise.all([a, b, c].map(keysOf));
    const kept = keys.flatMap((k) => [k.device.signSeed, k.device.kemSeed, ...k.epochs.map((e) => e.key)]);
    expect(kept.length).toBeGreaterThan(8);

    expect(await leaks(never, dirs, printed)).toEqual([]);
    // Nowhere at all, not even in the key file it was in.
    expect(await leaks(spellings(bytesOf(retired)), dirs, printed)).toEqual([]);
    // The device seeds and epoch keys in use: in the key files and nowhere else.
    expect(await leaks(kept.map(bytesOf).flatMap(spellings), dirs, printed, isKeyFile)).toEqual([]);

    await writeFile(join(c.home, "leak.txt"), bytesOf(kept[0]!).toString("hex"));
    expect(await leaks(spellings(bytesOf(kept[0]!)), dirs, printed, isKeyFile)).toEqual([join(c.home, "leak.txt")]);
  });
});
