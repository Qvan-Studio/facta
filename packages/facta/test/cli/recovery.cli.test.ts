import { describe, expect, it, vi } from "vitest";
import { runRecovery } from "../../src/cli/commands/recovery.ts";
import { CLEAR_SCREEN } from "../../src/cli/prompts/recovery-phrase.ts";
import { createRelaySetup, listDevicesAt } from "../../src/cli/wire.ts";
import { loadConfig } from "../../src/home/config.ts";
import { acquireProcessLock } from "../../src/adapters/sqlite/process-lock.ts";
import type { FactaPaths } from "../../src/home/paths.ts";
import { TEST_PHRASE } from "../adapters/crypto-noble/support.ts";
import { recoveryTerminal, type Script } from "../support/recovery-terminal.ts";
import { useRelays } from "../support/relay.ts";
import { startGroupIn, useSyncHomes } from "../support/sync-homes.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";

/* `facta recovery restore` and `rotate`, run in this process over the real relay. */

// No test may reach this machine's service manager, whatever it forgets to pass.
vi.mock("../../src/cli/service-access.ts", () => ({
  createServiceFor: () => null,
  startInstalledService: async () => false,
}));

const USAGE =
  "facta recovery: usage: facta recovery restore [--relay <url>] [--group <id>] | facta recovery rotate";
const PHRASE_QUESTION = "Recovery phrase (24 words): ";
const TTY = "facta recovery: Run this in a terminal: the recovery phrase is only typed or shown there.";

/** Types the phrase when asked for it and `other` to anything else. */
const typing = (phrase: string | null, other: string | null = "n"): Script => ({
  answer: (question) => (question === PHRASE_QUESTION ? phrase : other),
});

describe("facta recovery restore", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  async function group() {
    const { url } = await relays();
    const a = await home({ relay: { url }, sync: { mode: "manual" } });
    const phrase = await startGroupIn(a);
    await createRelaySetup(a, url).register();
    return { a, url, phrase };
  }

  /** A device after `facta init` that skipped sync: its own keys, no group. */
  async function fresh(): Promise<FactaPaths> {
    const paths = await home({ sync: { mode: "manual" } });
    await loadOrCreateDeviceIdentity(paths);
    return paths;
  }

  async function run(paths: FactaPaths, args: readonly string[], script: Script) {
    const made = recoveryTerminal(paths, script);
    const exit = await runRecovery(args, made.io);
    return { exit, ...made };
  }

  const freeLock = (paths: FactaPaths): boolean => {
    acquireProcessLock(paths.lock).release();
    return true;
  };

  it.each([
    ["without a daemon", false],
    ["with a daemon", true],
  ])("restores a device from the phrase, %s", async (_name, withDaemon) => {
    const { url, phrase } = await group();
    const c = await fresh();
    if (withDaemon) await daemon(c);

    const done = await run(c, ["restore", "--relay", url], typing(phrase));

    expect(done.err).toEqual([]);
    expect(done.exit).toBe(0);
    expect(done.out).toContain("Restored. This device is in the sync group.");
    expect(done.questions).toEqual([PHRASE_QUESTION, "Remove these devices? They may be lost or stolen. [Y/n] "]);
    expect(done.out.join("\n")).toContain("laptop");
    expect((await loadConfig(c)).relay?.url).toBe(url);
    expect((await listDevicesAt(c)).filter((d) => d.status === "trusted")).toHaveLength(2);
    expect(done.control.starts).toBe(withDaemon ? 1 : 0);
    expect(freeLock(c)).toBe(true);
  });

  it("removes the others when the answer is left empty", async () => {
    const { url, phrase } = await group();
    const c = await fresh();

    expect((await run(c, ["restore", "--relay", url], typing(phrase, ""))).exit).toBe(0);

    expect((await listDevicesAt(c)).filter((d) => d.status === "trusted")).toHaveLength(1);
  });

  it("asks three times for a phrase that is not one, and never shows what was typed", async () => {
    const { url } = await group();
    const c = await fresh();

    const done = await run(c, ["restore", "--relay", url], typing("abandon abandon zebra"));

    expect(done.exit).toBe(1);
    expect(done.questions).toEqual([PHRASE_QUESTION, PHRASE_QUESTION, PHRASE_QUESTION]);
    expect(done.err.at(-1)).toContain("That is not a valid 24-word recovery phrase.");
    expect([...done.out, ...done.err, ...done.screen].join()).not.toContain("zebra");
  });

  it("changes nothing when the input closes at the phrase", async () => {
    const { url } = await group();
    const c = await fresh();

    const done = await run(c, ["restore", "--relay", url], typing(null));

    expect([done.exit, done.err]).toEqual([1, ["facta recovery: Nothing was changed."]]);
  });

  it("changes nothing and frees the lock when the phrase opens no group", async () => {
    const { url } = await group();
    const c = await fresh();

    const done = await run(c, ["restore", "--relay", url], typing(TEST_PHRASE));

    expect([done.exit, done.err]).toEqual([1, ["facta recovery: No sync group on this relay uses this recovery phrase."]]);
    expect(freeLock(c)).toBe(true);
  });

  it("needs a relay, a terminal and an initialised device", async () => {
    const c = await fresh();
    const script = typing(TEST_PHRASE);

    expect(await run(c, ["restore"], script)).toMatchObject({
      exit: 2,
      err: ["facta recovery: --relay <url> is needed"],
      questions: [],
    });
    expect(await run(c, ["restore", "--relay", "https://a.example.com"], { ...script, isTTY: false })).toMatchObject({
      exit: 1,
      err: [TTY],
      questions: [],
    });
    expect(await run(await home({}), ["restore", "--relay", "https://a.example.com"], script)).toMatchObject({
      exit: 1,
      err: ['facta recovery: run "facta init" on this device first'],
      questions: [],
    });
  });

  it.each([
    [[]],
    [["restore", "abandon", "about"]],
    [["restore", "--phrase", "abandon"]],
    [["rotate", "abandon"]],
    [["rotate", "--relay", "https://a.example.com"]],
    [["restore", "--relay", "http://user:abandon@example.com"]],
  ])("is a usage error that echoes nothing: %j", async (args) => {
    const c = await fresh();

    const done = await run(c, args, typing(TEST_PHRASE));

    expect(done.exit).toBe(2);
    expect(done.err.join()).not.toContain("abandon");
    expect(done.questions).toEqual([]);
  });

  it("says how the command is used", async () => {
    expect((await run(await fresh(), [], typing(null))).err).toEqual([USAGE]);
  });
});

describe("facta recovery rotate", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();
  const NOTHING =
    "This rotation did not happen: the phrase just shown does not count. Keep every phrase you had before.";
  const DONE = "The new recovery phrase is in force. The old one no longer adds devices.";

  async function group() {
    const { url } = await relays();
    const a = await home({ relay: { url }, sync: { mode: "manual" } });
    const old = await startGroupIn(a);
    await createRelaySetup(a, url).register();
    return { a, url, old };
  }

  /** Reads the words off the screen and types back the ones asked for. */
  async function rotate(paths: FactaPaths, { typed }: { typed?: string | null } = {}) {
    const words: string[] = [];
    const made = recoveryTerminal(paths, {
      answer: (question) => {
        if (typed !== undefined) return typed;
        for (const [, position, word] of made.screen.join("").matchAll(/(\d+)\. ([a-z]+)/g)) {
          words[Number(position) - 1] = word as string;
        }
        return words[Number(/Word (\d+)/.exec(question)?.[1]) - 1] ?? "";
      },
    });
    const exit = await runRecovery(["rotate"], made.io);
    const phrase = () => words.join(" ");
    return { exit, phrase, ...made };
  }

  async function restore(url: string, phrase: string) {
    const c = await home({ sync: { mode: "manual" } });
    await loadOrCreateDeviceIdentity(c);
    const made = recoveryTerminal(c, typing(phrase));
    return { exit: await runRecovery(["restore", "--relay", url], made.io), ...made };
  }

  it.each([
    ["without a daemon", false],
    ["with a daemon", true],
  ])("puts a new phrase in force, %s", async (_name, withDaemon) => {
    const { a, url, old } = await group();
    if (withDaemon) await daemon(a);

    const done = await rotate(a);

    expect(done.err).toEqual([]);
    expect(done.exit).toBe(0);
    expect(done.out).toContain(DONE);
    expect(done.screen.at(-1)).toBe(CLEAR_SCREEN);
    expect(done.control.starts).toBe(withDaemon ? 1 : 0);
    acquireProcessLock(a.lock).release();
    expect((await restore(url, old)).exit).toBe(1);
    expect((await restore(url, done.phrase())).exit).toBe(0);
  });

  it.each([["three wrong words", "zebra"], ["a closed input", null]])("changes nothing on %s", async (_name, typed) => {
    const { a, url, old } = await group();
    await daemon(a);

    const done = await rotate(a, { typed });

    expect([done.exit, done.err]).toEqual([1, [`facta recovery: ${NOTHING}`]]);
    expect(done.screen.at(-1)).toBe(CLEAR_SCREEN);
    expect(done.control.starts).toBe(0);
    expect((await restore(url, old)).exit).toBe(0);
  });

  it("needs a terminal and a group on a relay", async () => {
    const alone = await home({ sync: { mode: "manual" } });
    await loadOrCreateDeviceIdentity(alone);
    const piped = recoveryTerminal(alone, { answer: () => null, isTTY: false });

    expect(await runRecovery(["rotate"], piped.io)).toBe(1);
    expect(piped.err).toEqual([TTY]);
    const none = await rotate(alone);
    expect([none.exit, none.err]).toEqual([1, ["facta recovery: no relay configured; run facta init --relay <url>"]]);
    expect(none.screen).toEqual([]);
  });
});
