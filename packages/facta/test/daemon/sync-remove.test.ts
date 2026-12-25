import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { createRelaySetup } from "../../src/cli/wire.ts";
import { readKeyFile } from "../../src/adapters/crypto-noble/index.ts";
import { decodeHlc, compareHlc } from "../../src/core/hlc.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import { useRelays } from "../support/relay.ts";
import { enrollIn, startGroupIn, useSyncHomes, type SyncDaemon } from "../support/sync-homes.ts";

/* `sync.removeDevice` over the socket: the daemon stamps and pushes the removal. */

const ctx = { agent: "test-agent" };
const remember = async ({ client }: SyncDaemon, text: string): Promise<string> =>
  (await client.call("memory.remember", { ctx, text, scope: "global", source: "manual" })).id;
const opsOf = ({ runtime }: SyncDaemon) => runtime.deps.store.ops.groupOps();

describe("removing a device through the daemon", { timeout: 40_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  async function group() {
    const { url } = await relays();
    const config = { relay: { url }, sync: { mode: "manual" } };
    const [a, b] = [await home(config), await home(config)];
    await startGroupIn(a);
    await createRelaySetup(a, url).register();
    const { deviceId } = await loadOrCreateDeviceIdentity(b);
    await enrollIn(a, b);
    return { url, a, b, deviceId };
  }

  it("removes it, and the daemon's next op is stamped after the new epoch", async () => {
    const { a, deviceId } = await group();
    const da = await daemon(a);
    await da.client.call("sync.run", {});
    const before = readKeyFile(a.home).state.currentEpochId;

    expect(await da.client.call("sync.removeDevice", { deviceId })).toEqual({ notSent: null });
    const id = await remember(da, "Saved through the daemon after the removal");

    const epoch = (await opsOf(da)).findLast((op) => op.structure.type === "key-epoch/v1")!;
    const [written] = (await da.runtime.deps.store.sync.outbox((await loadOrCreateDeviceIdentity(a)).deviceId, 10)).filter(
      (entry) => entry.opId === id,
    );
    expect(compareHlc(decodeHlc(written!.op.hlc), decodeHlc(epoch.hlc))).toBe(1);
    expect(readKeyFile(a.home).state.currentEpochId).not.toBe(before);
    await expect(da.client.call("sync.run", {})).resolves.toMatchObject({ pushed: 1, conflicts: 0 });
  });

  // The one cached service queues its own calls, so this holds even without the loop's lock.
  it("waits for a running cycle", async () => {
    const { a, deviceId } = await group();
    const da = await daemon(a);
    const { sync } = da.runtime.deps.store;
    const real = sync.pullFrontier.bind(sync);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    // The first cycle stops in its pull until released.
    const reads = vi.spyOn(sync, "pullFrontier").mockImplementationOnce(async () => (await held, real()));
    const cycle = da.client.call("sync.run", {});
    await vi.waitFor(() => expect(reads).toHaveBeenCalled());

    const removal = da.client.call("sync.removeDevice", { deviceId });
    const first = await Promise.race([removal.then(() => "removed"), sleep(500).then(() => "waiting")]);
    release();

    expect(first).toBe("waiting");
    await cycle;
    expect(await removal).toEqual({ notSent: null });
  });

  it("starts no cycle while a removal is under way", async () => {
    const { a, deviceId } = await group();
    const da = await daemon(a);
    await da.client.call("sync.run", {});
    const { sync } = da.runtime.deps.store;
    const real = sync.outboxCount.bind(sync);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    // The removal stops between its pull and its commit, where it works out its stamp.
    const counts = vi.spyOn(sync, "outboxCount").mockImplementationOnce(async (id) => (await held, real(id)));
    const removal = da.client.call("sync.removeDevice", { deviceId });
    await vi.waitFor(() => expect(counts).toHaveBeenCalled());

    const cycle = da.client.call("sync.run", {});
    const first = await Promise.race([cycle.then(() => "ran"), sleep(500).then(() => "waiting")]);
    release();

    expect(first).toBe("waiting");
    expect(await removal).toEqual({ notSent: null });
    await cycle;
  });

  it("answers with why a device cannot be removed", async () => {
    const { a } = await group();
    const da = await daemon(a);
    await expect(da.client.call("sync.removeDevice", { deviceId: "Z".repeat(43) })).rejects.toThrow(
      "That device is not in the group any more.",
    );
  });

  it("removes with no relay configured, and says so", async () => {
    const { a, deviceId } = await group();
    await writeFile(a.config, JSON.stringify({}));
    const da = await daemon(a);
    expect(await da.client.call("sync.removeDevice", { deviceId })).toEqual({ notSent: "no relay configured" });
  });

  it("is refused while a join is not checked", async () => {
    const { url, a, deviceId } = await group();
    const pendingJoin = { resume: "auto", deviceAddOpId: "01900000-0000-7000-8000-000000000000" };
    await writeFile(a.config, JSON.stringify({ relay: { url }, sync: { mode: "manual", pendingJoin } }));
    const da = await daemon(a);
    await expect(da.client.call("sync.removeDevice", { deviceId })).rejects.toThrow("sync is paused");
  });
});
