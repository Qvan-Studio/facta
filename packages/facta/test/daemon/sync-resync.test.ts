import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createSystemClock } from "../../src/adapters/clock-system/index.ts";
import { createNobleCrypto } from "../../src/adapters/crypto-noble/index.ts";
import { createSqliteStore } from "../../src/adapters/sqlite/index.ts";
import { produceSnapshot } from "../../src/app/snapshot/produce.ts";
import { snapshotDeps } from "../../src/app/sync/snapshot.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import type { FactaPaths } from "../../src/home/paths.ts";
import { httpTransport, useRelays } from "../support/relay.ts";
import { enrollIn, startGroupIn, useSyncHomes, type SyncDaemon } from "../support/sync-homes.ts";

/* `facta sync --resync` through a real daemon: it must force a bootstrap, a join waiting or not. */

/** Uploads a snapshot of what `paths`' device has, as its daemon would after 30 days. */
async function produceIn(paths: FactaPaths, url: string): Promise<void> {
  const device = await loadOrCreateDeviceIdentity(paths);
  const crypto = createNobleCrypto({ factaHome: paths.home });
  const store = await createSqliteStore({ path: paths.db });
  const syncGroupId = crypto.group()!.syncGroupId;
  const sign = (message: Uint8Array): string => crypto.sign(message);
  const transport = httpTransport({ baseUrl: url, syncGroupId, deviceId: device.deviceId, sign });
  try {
    const made = await produceSnapshot(
      snapshotDeps({
        store,
        transport,
        relayOrigin: url,
        crypto,
        clock: createSystemClock(),
        localDeviceId: device.deviceId,
        currentSyncGroupId: () => syncGroupId,
        afterCommit: () => undefined,
        log: () => undefined,
      }),
    );
    expect(made?.snapshotId).toBeDefined();
  } finally {
    await store.close();
  }
}

const bootstrappedAt = async ({ client }: SyncDaemon): Promise<string | null> =>
  (await client.call("sync.status", {})).sync.snapshot.lastBootstrapAt;

describe("sync --resync through the daemon", { timeout: 40_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  /** A has made a snapshot; B had everything before it, so an ordinary sync takes none. */
  async function caughtUp() {
    const { url } = await relays();
    const config = { relay: { url }, sync: { mode: "manual" } };
    const [a, b] = [await home(config), await home(config)];
    await startGroupIn(a);
    await enrollIn(a, b);
    const da = await daemon(a);
    await da.client.call("memory.remember", {
      ctx: { agent: "test-agent" },
      text: `Made-up note ${randomBytes(4).toString("hex")}`,
      scope: "global",
      source: "manual",
    });
    await da.client.call("sync.run", {});
    const db = await daemon(b);
    await db.client.call("sync.run", {});
    await produceIn(a, url);
    await db.client.call("sync.run", {});
    expect(await bootstrappedAt(db)).toBeNull();
    return { b, db };
  }

  it("forces a bootstrap", async () => {
    const { db } = await caughtUp();

    await db.client.call("sync.run", { resync: true });

    expect(await bootstrappedAt(db)).not.toBeNull();
  });

  it("forces one while a join still waits for its check", async () => {
    const { b, db } = await caughtUp();
    const config = JSON.parse(await readFile(b.config, "utf8")) as object;
    await writeFile(b.config, JSON.stringify({ ...config, sync: { mode: "manual", pendingJoin: { resume: "manual" } } }));

    await db.client.call("sync.run", { resync: true });

    expect(await bootstrappedAt(db)).not.toBeNull();
    expect((await db.client.call("sync.status", {})).sync.notice).toBeUndefined();
  });
});
