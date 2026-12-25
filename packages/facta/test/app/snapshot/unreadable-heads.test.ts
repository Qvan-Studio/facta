import { describe, expect, it } from "vitest";
import { createSnapshotService } from "../../../src/app/snapshot/index.ts";
import { snapshotDeps } from "../../../src/app/sync/snapshot.ts";
import { CryptoError, type Crypto } from "../../../src/core/ports/index.ts";
import type { Replica } from "../sync/replica.ts";
import { useWorld, write } from "../sync/world.ts";
import { joined, produce, spyOn, statusOf } from "./support.ts";

/** A service for `of` whose key ring cannot open the heads section while `broken` is set. */
function withKeys(of: Replica, error: Error) {
  const state = { broken: true, downloads: 0 };
  const crypto: Crypto = {
    ...of.crypto,
    open: (input) => {
      if (state.broken && input.part === "snapshot-heads") throw error;
      return of.crypto.open(input);
    },
  };
  const inner = of.transport;
  const spy = spyOn(inner, { getSnapshot: (id) => ((state.downloads += 1), inner.getSnapshot(id)) });
  const service = createSnapshotService(snapshotDeps({ ...of.deps(spy.transport), crypto }));
  return { state, service };
}

describe("a snapshot whose heads this device cannot open", () => {
  const world = useWorld();

  async function listed() {
    const { a } = await world.pair();
    await write(a, "Use pnpm here");
    await a.sync.syncOnce();
    await produce(a);
    return joined(a, () => world.replica());
  }

  it.each([
    ["unknown-epoch", new CryptoError("unknown-epoch", "made up")],
    ["key-failure", new Error("made-up key file failure")],
  ])("is not rejected for good: %s", async (why, error) => {
    const c = await listed();
    const { state, service } = withKeys(c, error);
    await service.maybeBootstrap();
    expect((await statusOf(c)).snapshot).toMatchObject({ lastRejection: why, lastBootstrapAt: null });

    state.broken = false;
    await service.maybeBootstrap();

    expect((await statusOf(c)).snapshot.lastBootstrapAt).not.toBeNull();
  });

  it("is kept through any number of local key failures, and given up over an epoch that never comes", async () => {
    const c = await listed();
    const local = withKeys(c, new Error("made-up key file failure"));
    for (let cycle = 0; cycle < 8; cycle += 1) await local.service.maybeBootstrap();
    expect(local.state.downloads).toBe(8);

    const epoch = withKeys(c, new CryptoError("unknown-epoch", "made up"));
    for (let cycle = 0; cycle < 8; cycle += 1) await epoch.service.maybeBootstrap();
    expect(epoch.state.downloads).toBe(5);
  });

  it("is still rejected when the section does not decrypt", async () => {
    const c = await listed();
    const { state, service } = withKeys(c, new CryptoError("auth-failed", "made up"));
    await service.maybeBootstrap();
    state.broken = false;
    await service.maybeBootstrap();

    expect(state.downloads).toBe(1);
    expect((await statusOf(c)).snapshot).toMatchObject({ lastRejection: "heads-section", lastBootstrapAt: null });
  });
});
