import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useRelays } from "../support/relay.ts";
import { startGroupIn, useSyncHomes } from "../support/sync-homes.ts";

/* What the daemon says and does when it cannot use the configured relay. */

describe("the daemon and the relay it is registered on", () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();
  const manual = (url: string): string => JSON.stringify({ relay: { url }, sync: { mode: "manual" } });

  it("refuses another relay and says so in the status", async () => {
    const [first, other] = [await relays(), await relays()];
    const paths = await home({ relay: { url: first.url }, sync: { mode: "manual" } });
    await startGroupIn(paths);
    const one = await daemon(paths);
    await one.client.call("sync.run", {});

    await writeFile(paths.config, manual(other.url));
    expect((await one.client.call("sync.status", {})).sync).toMatchObject({
      relayUrl: other.url,
      state: "error",
      lastError: expect.stringContaining("changing relays is not supported yet"),
    });
    await expect(one.client.call("sync.run", {})).rejects.toThrow("changing relays is not supported yet");
    await expect(one.client.call("sync.pull", { dryRun: true })).rejects.toThrow("changing relays is not supported yet");

    await writeFile(paths.config, manual(first.url));
    expect((await one.client.call("sync.status", {})).sync).toMatchObject({ state: "idle", lastError: null });
    await one.client.call("sync.run", {});
  });

  it("uses the sync keys once a failure at startup has passed", async () => {
    const { url } = await relays();
    const paths = await home({ relay: { url }, sync: { mode: "manual" } });
    await startGroupIn(paths);
    const keys = join(paths.home, "keys", "device.json");
    const good = await readFile(keys, "utf8");
    // The device identity still loads from this; the sync keys do not.
    await writeFile(keys, JSON.stringify({ ...(JSON.parse(good) as object), epochs: "broken" }));
    const one = await daemon(paths);
    await expect(one.client.call("sync.run", {})).rejects.toThrow("sync keys cannot be read");

    await writeFile(keys, good);
    await expect(one.client.call("sync.run", {})).resolves.toMatchObject({ rejected: 0 });
  });
});
