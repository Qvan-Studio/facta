import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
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
