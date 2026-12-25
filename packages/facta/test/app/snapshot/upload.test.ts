import { describe, expect, it } from "vitest";
import { TransportError, type Interruption, type TransportErrorKind } from "../../../src/core/ports/index.ts";
import type { Replica } from "../sync/replica.ts";
import { useWorld, write } from "../sync/world.ts";
import { DAY_MS, spyOn, statusOf, syncOver } from "./support.ts";

const HOUR_MS = 3_600_000;

const interrupted = (how: Interruption) => new TransportError("offline", "made up", undefined, undefined, undefined, how);
const refusal = (kind: TransportErrorKind, status: number) => new TransportError(kind, "made up", status);

/** `of`'s service whose uploads fail with `error` while `down` is set, and how many were tried. */
function uploading(of: Replica, error: TransportError) {
  const state = { down: true, tried: 0 };
  const inner = of.transport;
  const spy = spyOn(inner, {
    putSnapshot: (id, bytes) => {
      state.tried += 1;
      return state.down ? Promise.reject(error) : inner.putSnapshot(id, bytes);
    },
  });
  return { state, sync: syncOver(of, spy.transport) };
}

describe("a snapshot upload that does not finish", () => {
  const world = useWorld();

  async function due() {
    const { a } = await world.pair();
    await write(a, "Use pnpm here");
    await a.sync.syncOnce();
    a.clock.advance(31 * DAY_MS);
    return a;
  }

  it.each(["timed-out", "cut-off"] as const)("waits a day, not an hour, after one that %s", async (how) => {
    const a = await due();
    const { state, sync } = uploading(a, interrupted(how));
    await sync.syncOnce();
    a.clock.advance(HOUR_MS + 1);
    await sync.syncOnce();
    expect(state.tried).toBe(1);
    expect((await statusOf(a)).snapshot.lastProduceError).toBe("upload-too-slow");

    a.clock.advance(DAY_MS + 6 * HOUR_MS);
    await sync.syncOnce();
    expect(state.tried).toBe(2);
  });

  it("is given up after five, until a resync asks again", async () => {
    const a = await due();
    const { state, sync } = uploading(a, interrupted("timed-out"));
    for (let day = 0; day < 20; day += 1) {
      await sync.syncOnce();
      a.clock.advance(2 * DAY_MS);
    }
    expect(state.tried).toBe(5);
    expect((await statusOf(a)).snapshot.lastProduceError).toBe("upload-given-up");

    state.down = false;
    await sync.syncOnce({ resync: true });
    expect(state.tried).toBe(6);
    expect((await statusOf(a)).snapshot.lastProduceError).toBeNull();
  });

  it("still tries again after an hour when the relay could not be reached", async () => {
    const a = await due();
    const { state, sync } = uploading(a, new TransportError("offline", "made up"));
    await sync.syncOnce();
    a.clock.advance(HOUR_MS + 1);
    await sync.syncOnce();
    expect(state.tried).toBe(2);
    expect((await statusOf(a)).snapshot.lastProduceError).toBeNull();
  });

  it.each([
    ["payload-too-large", 413],
    ["over-quota", 429],
  ] as const)("says in status that the relay refuses it for good: %s", async (kind, status) => {
    const a = await due();
    const { state, sync } = uploading(a, refusal(kind, status));
    await sync.syncOnce();
    a.clock.advance(HOUR_MS + 1);
    await sync.syncOnce();
    expect(state.tried).toBe(1);
    expect((await statusOf(a)).snapshot.lastProduceError).toBe(kind);
  });
});
