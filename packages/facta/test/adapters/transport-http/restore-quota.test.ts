import { describe, expect, it } from "vitest";
import { restoreGroup, type RestoreUi } from "../../../src/app/recovery-restore.ts";
import { draftSyncIdentity } from "../../../src/app/sync-identity.ts";
import { memoryOf } from "../../app/command-parts.ts";
import { CTX, makeReplica, SCOPE, type Connect, type Replica } from "../../app/sync/replica.ts";
import { httpTransport, useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

/* Restoring into a full group, over the real relay: its reserve is what lets the DeviceAdd through. */

const ui: RestoreUi = {
  confirmDiscard: async () => true,
  confirmRemoval: async () => false,
  write: () => undefined,
};

describe("recovery restore in a full group, over the real relay", { timeout: 60_000 }, () => {
  const roomy = useRelays();
  // Every group is over this: only what the relay's reserve covers gets in.
  const full = useRelays(["--max-group-bytes", "1"]);
  const tempDir = useTempDirs();

  const connectTo =
    (url: string): Connect =>
    ({ deviceId, syncGroupId, crypto }) =>
      httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });

  it("enrolls the device and lets it read what is there", async () => {
    const before = await roomy();
    const connect = connectTo(before.url);
    const replica = async (): Promise<Replica> => makeReplica(await tempDir(), connect, Date.now());
    const [a, c] = [await replica(), await replica()];
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const draft = draftSyncIdentity({ crypto: a.crypto, store: a.store, clock: a.clock, device }, { deviceName: "laptop" });
    await draft.commit();
    await a.sync.registerGroup();
    await memoryOf(a).remember(CTX, { text: "written before the loss", scope: SCOPE, source: "manual" });
    await a.sync.syncOnce();
    // The same relay data, now with no room left.
    const after = await full(undefined, { dataDir: before.dataDir });
    c.clock.setWallMs(Date.now() + 1_000);
    const session = c.crypto.recovery.open(draft.phrase);

    await restoreGroup(
      {
        relayUrl: "https://relay.example.com",
        store: c.store,
        crypto: c.crypto,
        clock: c.clock,
        connect: (syncGroupId) =>
          connectTo(after.url)({ deviceId: c.crypto.device().deviceId, syncGroupId, crypto: c.crypto }),
        log: () => undefined,
        saveRelay: async () => undefined,
      },
      ui,
      { session, group: null, deviceName: "new laptop" },
    );
    session.dispose();

    const found = await c.store.memories.heads({}, { limit: 5 });
    expect(found.items.map((m) => m.content?.text)).toEqual(["written before the loss"]);
  });
});
