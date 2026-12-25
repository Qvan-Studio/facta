import { describe, expect, it, vi } from "vitest";
import { runDevice } from "../../src/cli/commands/device.ts";
import { createRelaySetup } from "../../src/cli/wire.ts";
import { DaemonConnectionClosedError } from "../../src/ipc/client.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import { both, terminal } from "../support/pairing-terminal.ts";
import { useRelays } from "../support/relay.ts";
import { startGroupIn, useSyncHomes } from "../support/sync-homes.ts";

/*
 * The daemon commits the DeviceAdd and the connection is lost before its answer arrives. The daemon
 * is real; only the client's `sync.addDevice` call is made to end that way.
 */
vi.mock("../../src/cli/daemon-probe.ts", async (original) => {
  const real = await original<typeof import("../../src/cli/daemon-probe.ts")>();
  return {
    ...real,
    openDaemon: async (...args: Parameters<typeof real.openDaemon>) => {
      const client = await real.openDaemon(...args);
      if (client === null) return null;
      return {
        ...client,
        daemonVersion: client.daemonVersion,
        close: () => client.close(),
        call: async (...call: Parameters<typeof client.call>) => {
          const answer = await client.call(...call);
          if (call[0] === "sync.addDevice") throw new DaemonConnectionClosedError();
          return answer;
        },
      };
    },
  };
});

describe("facta pair whose daemon connection is lost after the add was sent", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  it("says that the device may have been added, and how to go on", async () => {
    const relay = await relays();
    const a = await home({ relay: { url: relay.url }, sync: { mode: "manual" } });
    const j = await home({ sync: { mode: "manual" } });
    await startGroupIn(a);
    await createRelaySetup(a, relay.url).register();
    await loadOrCreateDeviceIdentity(j);
    await daemon(a);
    const one = terminal(a);

    expect(await both(one, terminal(j), ["--relay", relay.url])).toEqual({ a: 1, j: 1 });

    const said = one.err.join("\n");
    expect(said).toContain("may have been added");
    expect(said).toContain('"facta device list"');
    expect(said).toContain('"facta pair"');
    const list = terminal(a);
    await runDevice(["list"], list.io);
    expect(list.out).toHaveLength(2);
  });
});
