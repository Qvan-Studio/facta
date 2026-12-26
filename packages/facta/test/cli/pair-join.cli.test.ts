import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { b64uDecode } from "@qvan-studio/facta-protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runDevice } from "../../src/cli/commands/device.ts";
import { runJoin } from "../../src/cli/commands/join.ts";
import { runPair } from "../../src/cli/commands/pair.ts";
import { formatCode, lineReader, parseCode, type PairingIo } from "../../src/cli/prompts/sas.ts";
import { createRelaySetup, joinRelaySettings } from "../../src/cli/wire.ts";
import type { Logger } from "../../src/daemon/log.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import type { FactaPaths } from "../../src/home/paths.ts";
import { FACTA_VERSION } from "../../src/ipc/version.ts";
import { both, codeFrom, config, terminal, type Terminal } from "../support/pairing-terminal.ts";
import { useRelays } from "../support/relay.ts";
import { startGroupIn, useSyncHomes, type SyncDaemon } from "../support/sync-homes.ts";

/*
 * `facta pair`, `join` and `device list` run in this process against a real relay, two temporary
 * homes each. The session keys and shared secrets are recorded as they are derived, so the grep
 * at the end can look for them too.
 */

const derived = vi.hoisted(() => [] as Uint8Array[]);
vi.mock("../../src/adapters/crypto-noble/primitives.ts", async (original) => {
  const real = await original<typeof import("../../src/adapters/crypto-noble/primitives.ts")>();
  return {
    ...real,
    hkdfSha256: (ikm: Uint8Array, salt: Uint8Array | undefined, info: Uint8Array, length: number) => {
      const out = real.hkdfSha256(ikm, salt, info, length);
      if (new TextDecoder().decode(info) === "facta/pair/key/v1") derived.push(ikm.slice(), out.slice());
      return out;
    },
  };
});

const ctx = { agent: "test-agent" };
const MISMATCH = "Codes don't match. Pairing aborted; nothing was shared.";

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

/** Every secret of a home's key file. */
async function secretsOf(paths: FactaPaths): Promise<Uint8Array[]> {
  const keys = JSON.parse(await readFile(paths.deviceKeys, "utf8")) as {
    device: { signSeed: string; kemSeed: string };
    epochs: { key: string }[];
  };
  const stored = [keys.device.signSeed, keys.device.kemSeed, ...keys.epochs.map((e) => e.key)];
  return stored.map((text) => b64uDecode(text) as Uint8Array);
}

/** The places a secret shows up in, in any of its usual spellings. */
async function leaks(secrets: readonly Uint8Array[], dirs: readonly string[], texts: readonly string[]) {
  const needles = secrets.flatMap((secret) => {
    const bytes = Buffer.from(secret);
    const spellings = ["base64url", "base64", "hex"] as const;
    return [bytes, ...spellings.map((as) => Buffer.from(bytes.toString(as).replace(/=+$/, "")))];
  });
  const found: string[] = [];
  for (const file of (await Promise.all(dirs.map(filesUnder))).flat()) {
    if (file.endsWith(join("keys", "device.json"))) continue;
    const content = await readFile(file);
    if (needles.some((needle) => content.includes(needle))) found.push(file);
  }
  const printed = Buffer.from(texts.join("\n"));
  if (needles.some((needle) => printed.includes(needle))) found.push("output or log");
  return found;
}

describe("facta pair and facta join", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();
  beforeEach(() => void (derived.length = 0));

  /** A: registered on a fresh relay. J: a device key and nothing else. */
  async function world(sync: object = { mode: "manual" }) {
    const relay = await relays();
    const a = await home({ relay: { url: relay.url }, sync });
    const j = await home({ sync });
    await startGroupIn(a);
    await createRelaySetup(a, relay.url).register();
    await loadOrCreateDeviceIdentity(j);
    return { relay, url: relay.url, a, j };
  }

  it("pairs two homes without a terminal, saves the relay and lists both devices", async () => {
    const { relay, url, a, j } = await world();
    const [one, two] = [terminal(a), terminal(j)];

    expect(await both(one, two, ["--relay", `${url}/`])).toEqual({ a: 0, j: 0 });

    const sas = (screen: Terminal) => screen.out.filter((line) => line.startsWith("FACTA_SAS="));
    expect(one.out[0]).toMatch(/^FACTA_PAIR_CODE=[0-9A-Z]{26}$/);
    expect(sas(one)).toHaveLength(1);
    expect(sas(one)[0]).toMatch(/^FACTA_SAS=[0-9]{6}$/);
    expect(sas(two)).toEqual(sas(one));
    expect(one.questions).toEqual([""]); // one line from stdin, no prompt
    expect(await config(j)).toMatchObject({ relay: { url }, sync: { mode: "manual" } });
    expect(two.out.join()).not.toContain("Sync stays paused");

    const list = terminal(j);
    expect(await runDevice(["list"], list.io)).toBe(0);
    expect(list.out).toHaveLength(2);
    expect(list.out[0]).toMatch(/^laptop +[\w-]{8} +added \d{4}-\d\d-\d\d \d\d:\d\d by the recovery phrase$/);
    expect(list.out[1]).toMatch(/by laptop +\(this device\)$/);

    const printed = [one, two, list].flatMap((s) => [...s.out, ...s.err, ...s.questions]);
    const secrets = [...(await secretsOf(a)), ...(await secretsOf(j)), ...derived];
    expect(derived.length).toBeGreaterThanOrEqual(4);
    expect(await leaks(secrets, [a.home, j.home, relay.dataDir], printed)).toEqual([]);
  });

  it("finds a secret that is there, so an empty grep means something", async () => {
    const { a } = await world();
    const [secret] = await secretsOf(a);
    await writeFile(join(a.home, "leak.txt"), Buffer.from(secret as Uint8Array).toString("hex"));
    expect(await leaks([secret as Uint8Array], [a.home], [])).toEqual([join(a.home, "leak.txt")]);
  });

  it("through two running daemons: the joiner discards its own group and both see all memories", async () => {
    const { url, a, j } = await world({ mode: "auto", intervalSeconds: 3_600 });
    await writeFile(j.config, JSON.stringify({ relay: { url }, sync: { mode: "manual" } }));
    await startGroupIn(j);
    const logged: string[] = [];
    const log: Logger = {
      debug: (...args) => void logged.push(JSON.stringify(args)),
      info: (...args) => void logged.push(JSON.stringify(args)),
      warn: (...args) => void logged.push(JSON.stringify(args)),
      error: (...args) => void logged.push(JSON.stringify(args)),
      child: () => log,
    };
    const [da, dj] = [await daemon(a, log), await daemon(j, log)];
    const remember = async ({ client }: SyncDaemon, text: string) =>
      (await client.call("memory.remember", { ctx, text, scope: "global", source: "manual" })).id;
    const [fromA, fromJ] = [await remember(da, "Use pnpm for widgets"), await remember(dj, "Staging deploys on Fridays")];
    // The daemon now holds a relay connection for the joiner's own group.
    await dj.client.call("sync.pull", { dryRun: true });
    const [one, two] = [terminal(a, true), terminal(j, true)];

    expect(await both(one, two, [])).toEqual({ a: 0, j: 0 });

    expect(one.out.join("\n")).toContain(`npx --ignore-scripts @qvan-studio/facta@${FACTA_VERSION} join ${await codeFrom(one)} --relay ${url}`);
    expect(await codeFrom(one)).toMatch(/^(?:[0-9A-Z]{5}-){4}[0-9A-Z]{6}$/);
    expect(one.questions[0]).toMatch(/^Does the other device show \d{3} \d{3}\? \[y\/N\] $/);
    expect(two.questions[0]).toContain("Discard it");
    await da.client.call("sync.run", {});
    const recalled = async ({ client }: SyncDaemon, query: string) =>
      (await client.call("memory.recall", { ctx, query })).memories.map((m) => m.id);
    expect(two.out.join()).not.toContain("Sync stays paused");
    expect(await recalled(dj, "pnpm widgets")).toContain(fromA);
    expect(await recalled(da, "staging deploys")).toContain(fromJ);
    const status = async ({ client }: SyncDaemon) => client.call("sync.status", {});
    expect((await status(dj)).heads).toEqual((await status(da)).heads);
    expect((await status(dj)).sync).toMatchObject({ held: [], rejected: [] });
    const printed = [...one.out, ...two.out, ...one.err, ...two.err, ...logged];
    const secrets = [...(await secretsOf(a)), ...(await secretsOf(j)), ...derived];
    expect(await leaks(secrets, [a.home, j.home], printed)).toEqual([]);
  });

  it("exits 1 on both sides when the codes are refused", async () => {
    const { url, a, j } = await world();
    const [one, two] = [terminal(a), terminal(j, false, async () => "n")];

    expect(await both(one, two, ["--relay", url])).toEqual({ a: 1, j: 1 });

    expect(one.err).toEqual([MISMATCH]);
    expect(two.err).toEqual([MISMATCH]);
    expect((await config(j)).relay).toBeUndefined();
  });

  it("refuses what it cannot do, and never echoes a relay URL", async () => {
    const { url, a, j } = await world();
    const run = async (command: typeof runPair, args: string[], paths: FactaPaths) => {
      const screen = terminal(paths);
      return { code: await command(args, screen.io), err: screen.err.join() };
    };
    expect((await run(runPair, ["extra"], a)).code).toBe(2);
    expect((await run(runJoin, [], j)).code).toBe(2);
    expect((await run(runJoin, ["not-a-code"], j)).code).toBe(2);
    expect((await run(runDevice, [], a)).code).toBe(2);
    expect((await run(runDevice, ["remove"], a)).code).toBe(2);
    const noRelay = await run(runJoin, ["0".repeat(26)], j);
    expect(noRelay).toMatchObject({ code: 2, err: expect.stringContaining("--relay") });
    const bad = await run(runJoin, ["0".repeat(26), "--relay", "https://me:hunter2@relay.example.com"], j);
    expect(bad.code).toBe(2);
    expect(bad.err).not.toContain("hunter2");
    expect(await run(runPair, [], j)).toMatchObject({ code: 1, err: expect.stringContaining("no relay") });
    expect(await run(runJoin, ["0".repeat(26), "--relay", url], a)).toMatchObject({
      code: 1,
      err: "facta join: This device already belongs to a sync group.",
    });
    const fresh = await home();
    expect(await run(runJoin, ["0".repeat(26), "--relay", url], fresh)).toMatchObject({
      code: 1,
      err: expect.stringContaining("facta init"),
    });
  });
});

describe("the relay settings of a join", () => {
  const { home } = useSyncHomes();

  it.each([
    ["no sync settings", {}, "auto"],
    ["auto", { sync: { mode: "auto", intervalSeconds: 60 } }, "auto"],
    ["manual", { sync: { mode: "manual" } }, "manual"],
  ])("with %s: saved with sync paused, then the earlier mode back", async (_name, before, mode) => {
    const paths = await home({ logLevel: "debug", ...before });
    const settings = joinRelaySettings(paths);
    await settings.save("https://relay.example.com", "01900000-0000-7000-8000-000000000000");
    const paused = await config(paths);
    expect(paused).toMatchObject({ logLevel: "debug", relay: { url: "https://relay.example.com" }, sync: { mode: "manual" } });
    await settings.resume();
    expect(await config(paths)).toMatchObject({ ...before, sync: { mode } });
  });
});

describe("a typed pairing code", () => {
  it("is read with dashes, lower case and look-alike letters, and nothing else is taken", () => {
    const code = "0123456789ABCDEFGHJKMNPQRS";
    expect(parseCode(formatCode(code))).toBe(code);
    expect(parseCode("oi23456789abcdefghjkmnpqrs")).toBe(code);
    expect(parseCode(code.slice(1))).toBeNull();
    expect(parseCode(`U${code.slice(1)}`)).toBeNull();
  });
});

describe("reading answers from a pipe", () => {
  it("gives the lines one by one, also when they arrived together, then null", async () => {
    const input = new PassThrough();
    const reader = lineReader(input, new AbortController().signal);
    input.end("y\nn\n");
    expect([await reader(), await reader(), await reader()]).toEqual(["y", "n", null]);
  });

  it("gives null once interrupted", async () => {
    const stop = new AbortController();
    const reader = lineReader(new PassThrough(), stop.signal);
    const waiting = reader();
    stop.abort();
    expect(await waiting).toBeNull();
  });
});
