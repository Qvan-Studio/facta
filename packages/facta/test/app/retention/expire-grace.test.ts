import { describe, expect, it } from "vitest";
import { createRetentionService } from "../../../src/app/retention.ts";
import { readHeads } from "../../../src/app/sync/status.ts";
import type { Store } from "../../../src/core/ports/index.ts";
import { CTX, SCOPE } from "../sync/replica.ts";
import {
  contentOnRelay, contextText, converge, deleted, passDays, recalled, remember, retention, touch, useDevices,
  versionTexts, type Pair,
} from "./support.ts";

const TEXT = "Use pnpm in this repo";

/** A memory on both devices whose Expire has just been made by A's prune and pulled by B. */
async function expired({ a, b }: Pair): Promise<string> {
  const id = await remember(a, TEXT);
  await converge(a, b);
  passDays(181, a, b);
  expect((await a.memory.prune(CTX)).expired).toEqual([id]);
  await converge(a, b);
  expect(await recalled(b, "pnpm")).toEqual([]);
  return id;
}

async function sweepBoth({ a, b }: Pair): Promise<number[]> {
  const dropped = [(await retention(a).sweepExpired()).contentDropped, (await retention(b).sweepExpired()).contentDropped];
  await converge(a, b);
  return dropped;
}

describe("content after expiry", () => {
  const devices = useDevices();

  it("drops and deletes nothing inside 90 days, and a revival brings the content back", async () => {
    const pair = await devices.pair();
    const id = await expired(pair);
    passDays(89, pair.a, pair.b);
    expect(await sweepBoth(pair)).toEqual([0, 0]);
    expect([...deleted(pair.a), ...deleted(pair.b)]).toEqual([]);
    expect(await contentOnRelay(pair.a, id)).toBe("ok");

    await pair.b.memory.pin(CTX, { id, value: true });
    await converge(pair.b, pair.a);
    for (const each of [pair.a, pair.b]) expect(await recalled(each, "pnpm")).toEqual([TEXT]);
  });

  it("drops it on both devices and the relay after 90 days, and a later Touch does not bring it back", async () => {
    const pair = await devices.pair();
    const id = await expired(pair);
    passDays(91, pair.a, pair.b);
    expect(await sweepBoth(pair)).toEqual([1, 1]);
    for (const each of [pair.a, pair.b]) expect(await versionTexts(each, id)).toEqual([null]);
    expect(await contentOnRelay(pair.a, id)).toBe("gone");

    passDays(4, pair.a, pair.b);
    await touch(pair.a, id);
    await converge(pair.a, pair.b);
    for (const each of [pair.a, pair.b]) {
      expect((await each.store.memories.get(id))?.status).toBe("live");
      expect([await recalled(each, "pnpm"), await contextText(each)]).toEqual([[], expect.not.stringContaining(TEXT)]);
    }
    expect(await readHeads(pair.a)).toEqual(await readHeads(pair.b));
  });

  it("keeps a recalled memory's content when a device with a stale log prunes before it pulls", async () => {
    const pair = await devices.pair();
    const id = await remember(pair.a, TEXT);
    await converge(pair.a, pair.b);
    passDays(10, pair.a, pair.b);
    await pair.a.memory.recall(CTX, { query: "pnpm", currentScope: SCOPE });
    await pair.a.sync.push();

    passDays(191, pair.a, pair.b);
    expect((await pair.a.memory.prune(CTX)).expired).toEqual([]); // A knows it was used
    expect((await pair.b.memory.prune(CTX)).expired).toEqual([id]); // B has not pulled the Touch
    await converge(pair.b, pair.a);
    passDays(91, pair.a, pair.b);
    expect(await sweepBoth(pair)).toEqual([0, 0]);
    expect([...deleted(pair.a), ...deleted(pair.b)]).toEqual([]);
    for (const each of [pair.a, pair.b]) expect(await versionTexts(each, id)).toEqual([TEXT]);
    expect(await contentOnRelay(pair.a, id)).toBe("ok");
  });

  it("pulls before it deletes expired content, so a revival waiting on the relay keeps the relay's copy", async () => {
    const pair = await devices.pair();
    const id = await remember(pair.a, TEXT);
    await converge(pair.a, pair.b);
    passDays(181, pair.a, pair.b);
    expect((await pair.a.memory.prune(CTX)).expired).toEqual([id]); // and A stays offline
    passDays(4, pair.a, pair.b);
    await pair.b.memory.pin(CTX, { id, value: true });
    await pair.b.sync.push();

    passDays(91, pair.a, pair.b);
    expect((await retention(pair.a).sweepExpired()).contentDropped).toBe(1);
    await pair.a.sync.syncOnce();
    expect(deleted(pair.a)).toEqual([]);
    expect(await contentOnRelay(pair.a, id)).toBe("ok");
    expect((await pair.a.store.memories.get(id))?.status).toBe("live");
    expect(await versionTexts(pair.b, id)).toEqual([TEXT]);
  });

  it("sends the delete of expired content in the cycle that pushed the Expire, after the pull", async () => {
    const pair = await devices.pair();
    const id = await remember(pair.a, TEXT);
    await converge(pair.a, pair.b);
    passDays(181, pair.a, pair.b);
    await pair.a.memory.prune(CTX);
    passDays(91, pair.a, pair.b);
    await retention(pair.a).sweepExpired();
    await pair.a.sync.syncOnce();
    expect(deleted(pair.a)).toEqual([id]);
    expect(await contentOnRelay(pair.b, id)).toBe("gone");
  });

  it("converges when both devices prune on the same day", async () => {
    const pair = await devices.pair();
    const id = await remember(pair.a, TEXT);
    await converge(pair.a, pair.b);
    passDays(181, pair.a, pair.b);
    expect((await pair.a.memory.prune(CTX)).expired).toEqual([id]);
    expect((await pair.b.memory.prune(CTX)).expired).toEqual([id]);
    await converge(pair.a, pair.b);
    passDays(91, pair.a, pair.b);
    await sweepBoth(pair);
    expect(await readHeads(pair.a)).toEqual(await readHeads(pair.b));
    for (const each of [pair.a, pair.b]) {
      expect([(await each.store.memories.get(id))?.status, await versionTexts(each, id)]).toEqual(["expired", [null]]);
    }
  });

  it("asks the log gate inside every page's transaction, and ends the sweep once it is shut", async () => {
    const { a } = await devices.pair();
    const ids = [await remember(a, TEXT), await remember(a, "Release notes live in the changelog")];
    passDays(181, a);
    await a.memory.prune(CTX);
    passDays(91, a);
    // One component a page, so there is a second page to be refused.
    const paged: Store = {
      ...a.store,
      memories: { ...a.store.memories, expiredComponents: (page) => a.store.memories.expiredComponents({ ...page, limit: 1 }) },
    };
    let asked = 0;
    const gated = createRetentionService({
      store: paged, transport: null, clock: a.clock, log: () => undefined,
      logGate: async () => () => (asked += 1) === 1,
    });
    expect((await gated.sweepExpired()).contentDropped).toBe(1);
    expect(asked).toBe(2);
    const texts = await Promise.all(ids.map(async (id) => (await versionTexts(a, id))[0]));
    expect(texts.filter((text) => text === null)).toHaveLength(1);
  });
});
