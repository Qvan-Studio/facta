import { describe, expect, it } from "vitest";
import { registeredOrigin, saveRegisteredOrigin } from "../../../src/app/sync/relay-origin.ts";
import { createSyncService, type SyncService } from "../../../src/app/sync/index.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import { RELAY, startGroup, type Replica } from "./replica.ts";
import { offline, useWorld, write } from "./world.ts";

/* The group is registered on one relay; asking another one is refused before anything is sent. */

const OTHER = "https://other.example.com";

/** A service for `origin` whose transport counts every request. */
function serviceFor(on: Replica, origin: string): { sync: SyncService; requests: string[] } {
  const requests: string[] = [];
  const transport = new Proxy(on.transport, {
    get: (target, name: keyof Transport) =>
      (...args: never[]) => {
        requests.push(name);
        return (target[name] as (...a: never[]) => unknown)(...args);
      },
  });
  return { sync: createSyncService({ ...on.deps(transport), relayOrigin: origin }), requests };
}

const CALLS: readonly [string, (sync: SyncService) => Promise<unknown>][] = [
  ["registerGroup", (sync) => sync.registerGroup()],
  ["push", (sync) => sync.push()],
  ["pull", (sync) => sync.pull()],
  ["a dry-run pull", (sync) => sync.pull({ dryRun: true })],
  ["syncOnce", (sync) => sync.syncOnce()],
];

describe("the relay the group is registered on", () => {
  const world = useWorld();

  it("is stored when the registration succeeds, not before", async () => {
    const a = await world.replica();
    await startGroup(a);
    world.relay().failNext("putBody", offline());
    await expect(a.sync.registerGroup()).rejects.toThrow("made up outage");
    expect(await registeredOrigin(a.store)).toBeUndefined();
    await a.sync.registerGroup();
    expect(await registeredOrigin(a.store)).toBe(RELAY);
  });

  it.each(CALLS)("refuses %s for another origin and sends nothing", async (_name, call) => {
    const { a } = await world.pair();
    await write(a);
    const { sync, requests } = serviceFor(a, OTHER);
    await expect(call(sync)).rejects.toThrow("changing relays is not supported yet");
    expect(requests).toEqual([]);
  });

  describe("when it was never stored", () => {
    /** As a group registered before the origin was remembered. */
    const unknown = async (): Promise<Replica> => {
      const { a } = await world.pair();
      await a.store.transact((tx) => tx.sync.setValue("relayOrigin", ""));
      expect(await registeredOrigin(a.store)).toBeUndefined();
      return a;
    };

    it("asks the relay and stores the origin only once it answered", async () => {
      const a = await unknown();
      world.relay().failNext("pullHeaders", new TransportError("unauthorized", "made up refusal"));
      await expect(a.sync.registerGroup()).rejects.toThrow("The relay refuses this device");
      expect(await registeredOrigin(a.store)).toBeUndefined();

      const { sync, requests } = serviceFor(a, OTHER);
      expect(await sync.registerGroup()).toBe("already-registered");
      expect(requests).toEqual(["pullHeaders"]);
      expect(await registeredOrigin(a.store)).toBe(OTHER);
    });
  });

  it("can be stored for a device that joined a group", async () => {
    const a = await world.replica();
    await saveRegisteredOrigin(a.store, OTHER);
    expect(await registeredOrigin(a.store)).toBe(OTHER);
  });
});
