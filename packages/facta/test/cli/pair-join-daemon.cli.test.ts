import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createSystemClock } from "../../src/adapters/clock-system/index.ts";
import { readKeyFile } from "../../src/adapters/crypto-noble/index.ts";
import { runPair } from "../../src/cli/commands/pair.ts";
import { openDaemon } from "../../src/cli/daemon-probe.ts";
import { runSyncCommand } from "../../src/cli/sync-command.ts";
import { createRelaySetup, joinRelaySettings } from "../../src/cli/wire.ts";
import type { Logger } from "../../src/daemon/log.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import { both, config, terminal } from "../support/pairing-terminal.ts";
import { useRelays } from "../support/relay.ts";
import { enrollIn, startGroupIn, useSyncHomes, type SyncDaemon } from "../support/sync-homes.ts";

/* `facta pair` and `join` beside a running daemon, and what a join leaves behind for it. */

const ctx = { agent: "test-agent" };
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const remember = ({ client }: SyncDaemon, text: string) =>
  client.call("memory.remember", { ctx, text, scope: "global", source: "manual" });
const status = async ({ client }: SyncDaemon) => (await client.call("sync.status", {})).sync;

/** A relay that takes a request and says nothing until it is hung up. */
async function silentRelay() {
  let heard = (): void => undefined;
  const asked = new Promise<void>((resolve) => (heard = resolve));
  const server = createServer(() => heard());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const hangUp = (): void => {
    server.closeAllConnections();
    server.close();
  };
  return { url: `http://127.0.0.1:${port}`, asked, hangUp };
}

describe("facta pair beside a running daemon", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  async function registered() {
    const relay = await relays();
    const a = await home({ relay: { url: relay.url }, sync: { mode: "manual" } });
    const j = await home({ sync: { mode: "manual" } });
    await startGroupIn(a);
    await createRelaySetup(a, relay.url).register();
    await loadOrCreateDeviceIdentity(j);
    return { url: relay.url, a, j };
  }

  it("leaves the daemon able to push when another device's clock is ahead", async () => {
    const { url, a, j } = await registered();
    const peer = await home({ relay: { url }, sync: { mode: "manual" } });
    await loadOrCreateDeviceIdentity(peer);
    await enrollIn(a, peer);
    const da = await daemon(a);
    await da.client.call("sync.run", {});
    const dp = await daemon(peer, silent, createSystemClock({ physicalMs: () => Date.now() + 60_000 }));
    await remember(dp, "Written by a device whose clock is fast");
    await dp.client.call("sync.run", {});
    await da.client.call("sync.run", {});

    expect(await both(terminal(a), terminal(j), ["--relay", url])).toEqual({ a: 0, j: 0 });
    await remember(da, "Saved through the daemon after pairing");

    // The memory, and the wrap of the epoch for the device just paired.
    await expect(da.client.call("sync.run", {})).resolves.toMatchObject({ pushed: 2, conflicts: 0 });
    expect(await status(da)).toMatchObject({ state: "idle", lastError: null, outbound: { count: 0 } });
  });

  it("pairs from a group its daemon has only just registered", async () => {
    const relay = await relays();
    const a = await home({ relay: { url: relay.url }, sync: { mode: "manual" } });
    const j = await home({ sync: { mode: "manual" } });
    await startGroupIn(a);
    await loadOrCreateDeviceIdentity(j);
    await daemon(a);
    const one = terminal(a);

    expect(await both(one, terminal(j), ["--relay", relay.url])).toEqual({ a: 0, j: 0 });
    expect(one.err).toEqual([]);
  });
});

describe("a join that could not be checked, or was cut short", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  /** J is in A's group, and its config is as a join leaves it before the check. */
  async function unchecked(deviceAddOpId?: string) {
    const relay = await relays();
    const a = await home({ relay: { url: relay.url }, sync: { mode: "manual" } });
    const j = await home({ sync: { mode: "manual" } });
    await startGroupIn(a);
    await createRelaySetup(a, relay.url).register();
    await loadOrCreateDeviceIdentity(j);
    expect(await both(terminal(a), terminal(j), ["--relay", relay.url])).toEqual({ a: 0, j: 0 });
    const added = JSON.parse(await readFile(j.config, "utf8")) as object;
    const opId = deviceAddOpId ?? (await deviceAddOf(a));
    await writeFile(j.config, JSON.stringify({ ...added, sync: { mode: "auto" } }));
    await joinRelaySettings(j).save(relay.url, opId);
    return { url: relay.url, a, j };
  }

  async function deviceAddOf(a: Parameters<typeof daemon>[0]): Promise<string> {
    const { createSqliteStore } = await import("../../src/adapters/sqlite/index.ts");
    const store = await createSqliteStore({ path: a.db });
    try {
      const adds = (await store.ops.groupOps()).filter((op) => op.structure.type === "device-add/v1");
      return adds.at(-1)?.opId as string;
    } finally {
      await store.close();
    }
  }

  it("says how to go on, and a later sync that passes the check restores the mode", async () => {
    const { j } = await unchecked();
    const dj = await daemon(j);
    expect((await status(dj)).notice).toContain('run "facta sync"');

    await dj.client.call("sync.run", {});

    expect(await config(j)).toMatchObject({ sync: { mode: "auto" } });
    expect((await config(j)).sync).not.toHaveProperty("pendingJoin");
    expect(await status(dj)).toMatchObject({ mode: "auto" });
    expect((await status(dj)).notice).toBeUndefined();
  });

  it("stays in manual mode and pushes nothing while the check fails", async () => {
    const { j } = await unchecked("01900000-0000-7000-8000-000000000000");
    const dj = await daemon(j);
    await remember(dj, "Written before this device was checked");

    for (const method of ["sync.run", "sync.pull"] as const) {
      await expect(dj.client.call(method, {})).rejects.toThrow("Sync stays paused");
    }
    await expect(dj.client.call("sync.push", {})).rejects.toThrow('"facta sync"');

    expect(await config(j)).toMatchObject({ sync: { mode: "manual", pendingJoin: { resume: "auto" } } });
    expect(await status(dj)).toMatchObject({ outbound: { count: 1 } });
    expect((await status(dj)).notice).toContain('run "facta sync"');
    const err: string[] = [];
    const io = { relayConfigured: async () => true, connect: () => openDaemon(j), out: () => undefined };
    expect(await runSyncCommand("sync", [], { ...io, err: (line) => void err.push(line) })).toBe(1);
    expect(err.join()).toContain("Sync stays paused");
  });

  it("is checked by a command that runs without a daemon too", async () => {
    const { j } = await unchecked("01900000-0000-7000-8000-000000000000");
    const screen = terminal(j);

    expect(await runPair([], screen.io)).toBe(1);

    expect(screen.err.join()).toContain("Sync stays paused");
    expect(screen.out).toEqual([]);
  });

  it("asks for a new join when this device never took up the group, and will not register its own", async () => {
    const relay = await relays();
    const j = await home({ sync: { mode: "auto" } });
    await startGroupIn(j);
    await joinRelaySettings(j).save(relay.url, "01900000-0000-7000-8000-000000000000");
    const dj = await daemon(j);

    expect((await status(dj)).notice).toContain('"facta join"');
    await expect(dj.client.call("sync.run", {})).rejects.toThrow('"facta join"');
  });
});

describe("a joiner with its own unregistered group, its daemon in auto mode", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  /** J ran `init --relay` while the relay was away: keys and the URL, and nothing registered. */
  async function unregistered() {
    const relay = await relays();
    const a = await home({ relay: { url: relay.url }, sync: { mode: "manual" } });
    const j = await home({ relay: { url: relay.url }, sync: { mode: "auto" } });
    await startGroupIn(a);
    await createRelaySetup(a, relay.url).register();
    await startGroupIn(j);
    return { url: relay.url, a, j, dj: await daemon(j) };
  }

  const bootstrapOf = (paths: { home: string }) => readKeyFile(paths.home).state.bootstrap;

  it("does not register that group while the pairing runs, and joins", async () => {
    const { url, a, j, dj } = await unregistered();
    const refused: unknown[] = [];
    let questions = 0;
    const joiner = terminal(j, false, async () => {
      // The second question is the six digits: the daemon's next cycle falls in that wait.
      if ((questions += 1) === 2) await dj.client.call("sync.run", {}).catch((error: unknown) => refused.push(error));
      return "y";
    });

    expect(await both(terminal(a), joiner, ["--relay", url])).toEqual({ a: 0, j: 0 });

    expect(refused).toHaveLength(1);
    expect((await config(j)).sync).not.toHaveProperty("pendingJoin");
    expect(await config(j)).toMatchObject({ sync: { mode: "auto" } });
  });

  it("goes back to its own group, which the daemon then registers, when pairing ends early", async () => {
    const { url, a, j } = await unregistered();
    // J agrees to discard, then says no to the digits: its identity never leaves.
    let asked = 0;
    const no = terminal(j, false, async () => ((asked += 1) === 1 ? "y" : "n"));

    expect(await both(terminal(a), no, ["--relay", url])).toEqual({ a: 1, j: 1 });

    expect((await config(j)).sync).toEqual({ mode: "auto" });
    // No request is made here: the daemon has to have read the settings on its own.
    await vi.waitFor(() => expect(bootstrapOf(j)).toBeNull(), { timeout: 20_000, interval: 200 });
  });

  it("registers nothing after a join that was killed, and says how to go on", async () => {
    const { url, j, dj } = await unregistered();
    await joinRelaySettings(j).hold(url);

    await expect(dj.client.call("sync.run", {})).rejects.toThrow('"facta join"');
    await expect(createRelaySetup(j, url).register()).rejects.toThrow('"facta join"');
    const { notice } = await status(dj);
    expect(notice).toContain('"facta join"');
    expect(bootstrapOf(j)).not.toBeNull();

    // Giving up, as the notice says it: the pause goes and the device's own group syncs again.
    const file = await config(j);
    const sync = file.sync as { pendingJoin: { resume: string } };
    const { pendingJoin, ...rest } = sync;
    await writeFile(j.config, JSON.stringify({ ...file, sync: { ...rest, mode: pendingJoin.resume } }));
    expect((await status(dj)).notice).toBeUndefined();
    await dj.client.call("sync.run", {});
    expect(bootstrapOf(j)).toBeNull();
  });

  it("waits for a registration its daemon is already running", async () => {
    const relay = await silentRelay();
    const j = await home({ relay: { url: relay.url }, sync: { mode: "manual" } });
    await startGroupIn(j);
    const dj = await daemon(j);
    const running = dj.client.call("sync.register", {}).catch(() => undefined);
    await relay.asked;
    let held = false;

    const holding = joinRelaySettings(j)
      .hold(relay.url)
      .then(() => (held = true));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(held).toBe(false);
    relay.hangUp();

    await Promise.all([running, holding]);
    expect(held).toBe(true);
  });

  it("refuses to register it from a command without a daemon", async () => {
    const relay = await relays();
    const j = await home({ sync: { mode: "auto" } });
    await startGroupIn(j);
    await joinRelaySettings(j).hold(relay.url);

    await expect(createRelaySetup(j, relay.url).register()).rejects.toThrow('"facta join"');
    expect(bootstrapOf(j)).not.toBeNull();
  });
});

describe("the relay settings of a join that fails", () => {
  const { home } = useSyncHomes();

  it("are put back as they were, with the other settings left alone", async () => {
    const paths = await home({ logLevel: "debug", sync: { mode: "auto", intervalSeconds: 60 } });
    const settings = joinRelaySettings(paths);
    await settings.save("https://relay.example.com", "01900000-0000-7000-8000-000000000000");
    await settings.restore();
    expect(await config(paths)).toEqual({ logLevel: "debug", sync: { mode: "auto", intervalSeconds: 60 } });
  });

  it("remember the mode from before a join that was cut short", async () => {
    const paths = await home({ sync: { mode: "auto" } });
    await joinRelaySettings(paths).save("https://relay.example.com", "01900000-0000-7000-8000-000000000000");
    const again = joinRelaySettings(paths);
    await again.save("https://relay.example.com", "01900000-0000-7000-8000-000000000001");
    await again.resume();
    expect(await config(paths)).toMatchObject({ sync: { mode: "auto" } });
    expect((await config(paths)).sync).not.toHaveProperty("pendingJoin");
  });
});
