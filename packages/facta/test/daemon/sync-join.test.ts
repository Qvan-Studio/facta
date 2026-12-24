import { describe, expect, it } from "vitest";
import type { SyncService } from "../../src/app/sync/index.ts";
import { TransportError, type Crypto, type Store } from "../../src/core/ports/index.ts";
import { checkingJoin } from "../../src/daemon/sync-join.ts";

/* The order of pull, check and push while a join waits for its check. */

const PULLED = { applied: 1, held: 0, rejected: 0, released: 0 };

/** A group whose log holds no DeviceAdd, so the check fails; or no id to check, so it passes. */
function joined(deviceAddOpId: string | undefined, pushRefusal?: Error) {
  const calls: string[] = [];
  const service: SyncService = {
    registerGroup: async () => "already-registered",
    push: async () => (calls.push("push"), { pushed: 1, conflicts: 0 }),
    pull: async () => (calls.push("pull"), PULLED),
    syncOnce: async () => {
      calls.push("cycle");
      if (pushRefusal !== undefined) throw pushRefusal;
      return { ...PULLED, pushed: 1, conflicts: 0 };
    },
  };
  let waiting = true;
  const checked = checkingJoin(service, {
    store: { ops: { groupOps: async () => [] } } as unknown as Store,
    crypto: { group: () => ({ recovery: { signPublicKey: "k" } }), pendingBootstrap: () => null } as unknown as Crypto,
    deviceId: "d",
    pendingJoin: () => (waiting ? { resume: "auto" as const, ...(deviceAddOpId === undefined ? {} : { deviceAddOpId }) } : undefined),
    endPause: async () => void (waiting = false),
  });
  return { checked, calls, waiting: () => waiting };
}

describe("sync while a join is unchecked", () => {
  it("pushes nothing and fails when the check fails", async () => {
    const made = joined("01900000-0000-7000-8000-000000000000");
    await expect(made.checked.syncOnce()).rejects.toThrow("Sync stays paused");
    await expect(made.checked.push()).rejects.toThrow('"facta sync"');
    await expect(made.checked.pull()).rejects.toThrow("Sync stays paused");
    expect(made.calls).toEqual(["pull", "pull"]);
    expect(made.waiting()).toBe(true);
  });

  it("checks after the pull even when the push is then refused", async () => {
    const made = joined(undefined, new TransportError("over-quota", "the group is full"));
    await expect(made.checked.syncOnce()).rejects.toThrow("the group is full");
    expect(made.waiting()).toBe(false);
  });

  it("counts what both pulls brought", async () => {
    const made = joined(undefined);
    await expect(made.checked.syncOnce()).resolves.toMatchObject({ applied: 2, pushed: 1 });
    expect(made.calls).toEqual(["pull", "cycle"]);
  });
});
