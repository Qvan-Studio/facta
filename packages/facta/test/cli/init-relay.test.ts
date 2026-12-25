import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createNobleCrypto } from "../../src/adapters/crypto-noble/index.ts";
import { runInit } from "../../src/cli/commands/init.ts";
import { UPGRADE_STEPS, type InitContext } from "../../src/cli/init-steps/index.ts";
import { createRelaySetup } from "../../src/cli/wire.ts";
import { useRelays } from "../support/relay.ts";
import { startGroupIn, useSyncHomes } from "../support/sync-homes.ts";
import { runStep, useWorlds, type FakeWorld } from "./init-steps/context.ts";

const DIFFERENT = "changing relays is not supported yet";

async function init(world: FakeWorld, args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runInit(["--yes", ...args], {
    platform: process.platform,
    arch: process.arch,
    isTTY: false,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    confirm: () => Promise.resolve(true),
    createContext: (output, { relayUrl }) => {
      const relay = relayUrl === null ? {} : { relay: createRelaySetup(world.ctx.paths, relayUrl) };
      const ctx: InitContext = { ...world.ctx, ...relay, ...output, print: (line) => out.push(line) };
      return Promise.resolve(ctx);
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const relayOf = async (world: FakeWorld): Promise<unknown> =>
  (JSON.parse(await readFile(world.ctx.paths.config, "utf8")) as { relay?: unknown }).relay;
const pending = (home: string): boolean => createNobleCrypto({ factaHome: home }).pendingBootstrap() !== null;

/** Some of these tests run `init` four times, which can pass the default 5 s on a busy Windows runner. */
const INIT_TIMEOUT_MS = 20_000;

describe("facta init --relay", { timeout: INIT_TIMEOUT_MS }, () => {
  const relays = useRelays();
  const makeWorld = useWorlds();

  /** Initialised once, then given sync keys as a terminal run would. */
  async function withKeys(): Promise<FakeWorld> {
    const world = await makeWorld();
    expect((await init(world, [])).code).toBe(0);
    await world.ctx.sync.draft((draft) => draft.commit());
    return world;
  }

  it("saves the relay, registers the group and clears the bootstrap; a second run changes nothing", async () => {
    const { url } = await relays();
    const world = await withKeys();
    const first = await init(world, ["--relay", `${url}/`]);
    expect(first).toMatchObject({ code: 0, err: "" });
    expect(first.out).toContain(`sync group registered on ${url}`);
    expect(await relayOf(world)).toEqual({ url });
    expect(pending(world.ctx.paths.home)).toBe(false);

    const config = await readFile(world.ctx.paths.config, "utf8");
    const second = await init(world, ["--relay", url]);
    expect(second.code).toBe(0);
    expect(second.out).toContain(`already registered on ${url}`);
    expect(second.out).not.toContain("sync group registered on");
    expect(await readFile(world.ctx.paths.config, "utf8")).toBe(config);
  });

  it("refuses another relay and changes nothing", async () => {
    const { url } = await relays();
    const world = await withKeys();
    await init(world, ["--relay", url]);
    const run = await init(world, ["--relay", "https://relay.example.com"]);
    expect(run).toMatchObject({ code: 1 });
    expect(run.err).toContain(DIFFERENT);
    expect(await relayOf(world)).toEqual({ url });
  });

  /** As after the user takes `relay` out of config.json to stop syncing. */
  const unconfigure = (world: FakeWorld): Promise<void> => writeFile(world.ctx.paths.config, "{}");
  const forgetOrigin = (world: FakeWorld): void => {
    const db = new DatabaseSync(world.ctx.paths.db);
    db.prepare("DELETE FROM sync_kv WHERE key = 'relayOrigin'").run();
    db.close();
  };

  it("still refuses another relay once relay was removed from config.json, and takes the same one", async () => {
    const [first, other] = [await relays(), await relays()];
    const world = await withKeys();
    await init(world, ["--relay", first.url]);
    await unconfigure(world);

    const refused = await init(world, ["--relay", other.url]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(DIFFERENT);
    expect(refused.out).not.toContain("already registered on");
    expect(await relayOf(world)).toBeUndefined();

    expect((await init(world, ["--relay", first.url])).code).toBe(0);
    expect(await relayOf(world)).toEqual({ url: first.url });
  });

  it.each([
    ["with relay in config.json", false],
    ["with relay removed from config.json", true],
  ])("checks a group of unknown origin with the relay, %s", async (_name, removed) => {
    const [first, other] = [await relays(), await relays()];
    const world = await withKeys();
    await init(world, ["--relay", first.url]);
    forgetOrigin(world);
    if (removed) await unconfigure(world);
    const before = await relayOf(world);

    const wrong = await init(world, ["--relay", other.url]);
    expect(wrong.code).toBe(1);
    expect(wrong.out).not.toContain("already registered on");
    expect(await relayOf(world)).toEqual(before);

    const right = await init(world, ["--relay", first.url]);
    expect(right.code).toBe(0);
    expect(right.out).not.toContain(`already registered on ${first.url}`);
    expect((await init(world, ["--relay", first.url])).out).toContain(`already registered on ${first.url}`);
  });

  it("lets a mistyped URL be corrected while nothing is registered", async () => {
    const { url } = await relays();
    const world = await withKeys();
    expect((await init(world, ["--relay", "http://127.0.0.1:1"])).code).toBe(1);
    const fixed = await init(world, ["--relay", url]);
    expect(fixed).toMatchObject({ code: 0, err: "" });
    expect(await relayOf(world)).toEqual({ url });
    expect(pending(world.ctx.paths.home)).toBe(false);
  });

  it.each(["ftp://relay.example.com", "http://relay.example.com", "https://me:secret@relay.example.com"])(
    "refuses %s before doing anything",
    async (bad) => {
      const world = await makeWorld();
      const run = await init(world, ["--relay", bad]);
      expect(run).toMatchObject({ code: 2, out: "" });
      expect(run.err).toContain("--relay must be");
      expect(run.err).not.toContain("secret");
    },
  );

  it("keeps the other keys of config.json", async () => {
    const { url } = await relays();
    const world = await withKeys();
    await writeFile(world.ctx.paths.config, JSON.stringify({ logLevel: "debug", later: { flag: 1 } }));
    await init(world, ["--relay", url]);
    expect(JSON.parse(await readFile(world.ctx.paths.config, "utf8"))).toEqual({ logLevel: "debug", later: { flag: 1 }, relay: { url } });
  });

  it("without sync keys saves the relay and says what to do", async () => {
    const world = await makeWorld();
    const run = await init(world, ["--relay", "https://relay.example.com"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("no sync keys yet");
    expect(run.out).not.toContain("sync group registered");
    expect(await relayOf(world)).toEqual({ url: "https://relay.example.com" });
  });

  it("keeps the relay when it cannot be reached, fails, and registers on a later run", async () => {
    const world = await withKeys();
    const run = await init(world, ["--relay", "http://127.0.0.1:1"]);
    expect(run.code).toBe(1);
    expect(run.out).toContain("the relay could not be reached");
    expect(await relayOf(world)).toEqual({ url: "http://127.0.0.1:1" });
    expect(pending(world.ctx.paths.home)).toBe(true);
  });

  it("stays configured through facta upgrade's steps", async () => {
    const { url } = await relays();
    const world = await withKeys();
    await init(world, ["--relay", url]);
    expect(UPGRADE_STEPS.map((step) => step.name)).not.toContain("config");
    for (const { name } of UPGRADE_STEPS) await runStep(name, world.ctx);
    expect(await relayOf(world)).toEqual({ url });
  });
});

describe("facta init --relay with a running daemon", () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  it("registers through the daemon and asks it for a first cycle", async () => {
    const { url } = await relays();
    const paths = await home({ sync: { mode: "manual" } });
    await startGroupIn(paths);
    const one = await daemon(paths);
    await writeFile(paths.config, JSON.stringify({ relay: { url }, sync: { mode: "manual" } }));
    const setup = createRelaySetup(paths, url);
    expect(await setup.state()).toBe("unregistered");
    await setup.register();
    expect(await setup.state()).toBe("registered");
    expect(await setup.requestSync()).toBe("done");
    expect((await one.client.call("sync.status", {})).sync).toMatchObject({ relayUrl: url, state: "idle", lastPushAt: expect.any(String) });
  });

  it("reports no daemon when none runs", async () => {
    const paths = await home();
    expect(await createRelaySetup(paths, "https://relay.example.com").requestSync()).toBe("no-daemon");
    expect(await createRelaySetup(paths, "https://relay.example.com").state()).toBe("no-keys");
  });
});
