import { describe, expect, it } from "vitest";
import { createNobleCrypto } from "../../src/adapters/crypto-noble/index.ts";
import { createRelaySetup, syncServiceFor, withSyncDeps } from "../../src/cli/wire.ts";
import type { FactaPaths } from "../../src/home/paths.ts";
import { useRelays } from "../support/relay.ts";
import { startGroupIn, useSyncHomes } from "../support/sync-homes.ts";

/* A `facta device reset` that did not finish: nothing syncs, and both the daemon and the CLI say why. */

const UNFINISHED = 'A device reset has not finished: run "facta device reset" again.';

const reset = (paths: FactaPaths): Promise<void> =>
  createNobleCrypto({ factaHome: paths.home }).beginDeviceReset().commit();

describe("an unfinished device reset", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  async function halfReset() {
    const { url } = await relays();
    const paths = await home({ relay: { url }, sync: { mode: "manual" } });
    await startGroupIn(paths);
    await createRelaySetup(paths, url).register();
    await reset(paths);
    return { paths, url };
  }

  it("stops the daemon's sync and says so in status", async () => {
    const { paths } = await halfReset();
    const { client } = await daemon(paths);

    await expect(client.call("sync.run", {})).rejects.toThrow(UNFINISHED);
    expect((await client.call("sync.status", {})).sync.notice).toBe(UNFINISHED);
  });

  it("stops a sync without a daemon", async () => {
    const { paths, url } = await halfReset();

    await expect(withSyncDeps(paths, async (deps) => syncServiceFor(paths, url, deps))).rejects.toThrow(UNFINISHED);
  });
});
