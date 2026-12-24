import { describe, expect, it } from "vitest";
import { markForksSeen } from "../../../src/app/seen-forks.ts";
import { readSyncStatus } from "../../../src/app/sync/status.ts";
import { CTX, type Replica } from "../sync/replica.ts";
import {
  contentOnRelay, converge, passDays, remember, revise, setHistory, useDevices, versionTexts,
} from "./support.ts";

const trimmed = async (on: Replica): Promise<readonly string[]> => (await on.memory.prune(CTX)).trimmed;

/** What a human `facta status` does: read, then report the forks shown. */
const seeForks = async (on: Replica) => {
  const status = await readSyncStatus({
    store: on.store, clock: on.clock, crypto: on.crypto, localDeviceId: on.deviceId, relayUrl: null, mode: "manual",
    loop: { state: "idle", lastPushAt: null, lastPullAt: null, nextAttemptAt: null, lastError: null },
    indexingBacklog: () => Promise.resolve(0),
  });
  await markForksSeen(on.store, status.forks.map((fork) => fork.demotedId));
};

describe("history trimming over sync", () => {
  const devices = useDevices();

  it("trims nothing without a setting, trims on both sides with `trim`, and nothing after a later `keep`", async () => {
    const { a, b } = await devices.pair();
    const first = await remember(a, "Use pnpm 8", "manual");
    const second = await revise(a, first, "Use pnpm 9");
    await converge(a, b);
    passDays(91, a, b);
    expect([await trimmed(a), await trimmed(b)]).toEqual([[], []]);

    await setHistory(a, "trim");
    expect(await trimmed(a)).toEqual([first]);
    await converge(a, b);
    for (const each of [a, b]) expect(await versionTexts(each, second)).toEqual([null, "Use pnpm 9"]);
    expect([await contentOnRelay(a, first), await contentOnRelay(a, second)]).toEqual(["gone", "ok"]);

    await setHistory(b, "keep");
    await converge(b, a);
    await revise(a, second, "Use pnpm 10");
    await converge(a, b);
    passDays(91, a, b);
    expect([await trimmed(a), await trimmed(b)]).toEqual([[], []]);
  });

  it("trims a demoted fork successor only once this device has listed it in status", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, "Use pnpm 8", "manual");
    await converge(a, b);
    passDays(1, a, b);
    const mine = await revise(a, id, "Use pnpm 9");
    b.clock.advance(1000);
    const theirs = await revise(b, id, "Use bun");
    await converge(a, b);
    await setHistory(a, "trim");
    passDays(91, a, b);

    expect(await trimmed(a)).toEqual([id]); // the shared ancestor, not the demoted successor
    await seeForks(a);
    expect(await trimmed(a)).toEqual([mine]);
    expect(await versionTexts(a, theirs)).toEqual([null, null, "Use bun"]);
  });
});
