import { beforeEach, describe, expect, it } from "vitest";
import { sortByOrderKey } from "../../../src/core/op/order.ts";
import type { Op } from "../../../src/core/op/types.ts";
import type { Store } from "../../../src/core/ports/index.ts";
import { expire, forget, pin, remember, resetOpBuilders, revise } from "../../support/ops.ts";
import { apply, useStores, type MakeStore } from "../harness.ts";

const REPO = "repo:acme/widgets" as const;
const OTHER_REPO = "repo:acme/gadgets" as const;

async function allHeadIds(store: Store, filter: Parameters<Store["memories"]["heads"]>[0]): Promise<string[]> {
  const page = await store.memories.heads(filter, { limit: 200 });
  return page.items.map((m) => m.id);
}

export function readsContract(makeStore: MakeStore): void {
  describe("memory reads", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    describe("heads", () => {
      it("pages 25 live heads by 10, newest first, without duplicates", async () => {
        const store = await open();
        const ops = Array.from({ length: 25 }, (_, i) => remember({ text: `memory ${i}` }, { at: 1000 + i * 10 }));
        await apply(store, ...ops);
        const newestFirst = sortByOrderKey(ops).reverse().map((o) => o.opId);

        const pages = [];
        let cursor: string | undefined;
        do {
          const page = await store.memories.heads({}, cursor === undefined ? { limit: 10 } : { limit: 10, cursor });
          pages.push(page);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);

        expect(pages.map((p) => p.items.length)).toEqual([10, 10, 5]);
        expect(pages.map((p) => p.nextCursor !== null)).toEqual([true, true, false]);
        expect(pages.flatMap((p) => p.items.map((m) => m.id))).toEqual(newestFirst);
      });

      it("gives a null cursor when everything fits in one page", async () => {
        const store = await open();
        await apply(store, remember(), remember());
        expect((await store.memories.heads({}, { limit: 2 })).nextCursor).toBeNull();
      });

      it("filters by scope, status, kind and pinned, each returning exactly the matching heads", async () => {
        const store = await open();
        const globalFact = remember({ text: "g1", scope: "global", kind: "fact" }, { at: 1000 });
        const repoConv = remember({ text: "r1", scope: REPO, kind: "convention" }, { at: 2000 });
        const repoGotcha = remember({ text: "r2", scope: REPO, kind: "gotcha" }, { at: 3000 });
        const otherPref = remember({ text: "o1", scope: OTHER_REPO, kind: "preference" }, { at: 4000 });
        const expired = remember({ text: "e1", scope: REPO, kind: "fact" }, { at: 1500 });
        const gone = remember({ text: "x1", scope: REPO, kind: "fact" }, { at: 1600 });
        await apply(store, globalFact, repoConv, repoGotcha, otherPref, expired, gone);
        await apply(store, pin(repoGotcha.opId, true, { at: 5000 }), expire(expired.opId, 3000, { at: 6000 }));
        await apply(store, forget(gone.opId, [gone.opId], { at: 7000 }));
        const ids = (...ops: Op[]): string[] => sortByOrderKey(ops).reverse().map((o) => o.opId);

        expect(await allHeadIds(store, {})).toEqual(ids(globalFact, repoConv, repoGotcha, otherPref));
        expect(await allHeadIds(store, { scopes: [REPO] })).toEqual(ids(repoConv, repoGotcha));
        expect(await allHeadIds(store, { scopes: ["global", OTHER_REPO] })).toEqual(ids(globalFact, otherPref));
        expect(await allHeadIds(store, { statuses: ["expired"] })).toEqual(ids(expired));
        expect(await allHeadIds(store, { statuses: ["live", "expired"] })).toEqual(
          ids(globalFact, repoConv, repoGotcha, otherPref, expired),
        );
        expect(await allHeadIds(store, { kinds: ["fact"] })).toEqual(ids(globalFact));
        expect(await allHeadIds(store, { kinds: ["gotcha", "preference"] })).toEqual(ids(repoGotcha, otherPref));
        expect(await allHeadIds(store, { pinned: true })).toEqual(ids(repoGotcha));
        expect(await allHeadIds(store, { pinned: false })).toEqual(ids(globalFact, repoConv, otherPref));
        expect(await allHeadIds(store, { scopes: [REPO], kinds: ["convention"], pinned: false })).toEqual(ids(repoConv));
      });

      it("rejects a limit outside 1..200 and a malformed cursor with RangeError", async () => {
        const store = await open();
        await expect(store.memories.heads({}, { limit: 0 })).rejects.toBeInstanceOf(RangeError);
        await expect(store.memories.heads({}, { limit: 201 })).rejects.toBeInstanceOf(RangeError);
        await expect(store.memories.heads({}, { limit: 10, cursor: "not a cursor!" })).rejects.toBeInstanceOf(
          RangeError,
        );
      });
    });

    it("get returns each status and null for an unknown id", async () => {
      const store = await open();
      const live = remember({ text: "live" }, { at: 1000 });
      const old = remember({ text: "old" }, { at: 1100 });
      const next = revise(old.opId, { text: "new" }, { at: 1200 });
      const gone = remember({ text: "gone" }, { at: 1300 });
      const stale = remember({ text: "stale" }, { at: 1400 });
      await apply(store, live, old, next, gone, stale);
      await apply(store, forget(gone.opId, [gone.opId], { at: 2000 }), expire(stale.opId, 1500, { at: 3000 }));

      const status = async (id: string): Promise<string | undefined> => (await store.memories.get(id))?.status;
      expect([live, old, next, gone, stale].map((o) => o.opId)).toHaveLength(5);
      expect(await status(live.opId)).toBe("live");
      expect(await status(old.opId)).toBe("superseded");
      expect(await status(next.opId)).toBe("live");
      expect(await status(gone.opId)).toBe("forgotten");
      expect(await status(stale.opId)).toBe("expired");
      expect(await store.memories.get("0197a000-0000-7000-8000-000000000000")).toBeNull();
    });

    it("scopeCounts counts heads with content per scope, sorted by scope", async () => {
      const store = await open();
      const a = remember({ scope: REPO }, { at: 1000 });
      const b = remember({ scope: REPO }, { at: 1100 });
      const c = remember({ scope: "global" }, { at: 1200 });
      const d = remember({ scope: OTHER_REPO }, { at: 1300 });
      const gone = remember({ scope: OTHER_REPO }, { at: 1400 });
      const old = remember({ scope: REPO }, { at: 1500 });
      const next = revise(old.opId, { scope: REPO }, { at: 1600 });
      await apply(store, a, b, c, d, gone, old, next);
      await apply(store, expire(b.opId, 1150, { at: 2000 }), forget(gone.opId, [gone.opId], { at: 2100 }));

      expect(await store.memories.scopeCounts()).toEqual([
        { scope: "global", live: 1, expired: 0 },
        { scope: OTHER_REPO, live: 1, expired: 0 },
        { scope: REPO, live: 2, expired: 1 },
      ]);
    });

    it("chain returns every version of the component, all statuses, order-key ascending", async () => {
      const store = await open();
      const r = remember({ text: "one" }, { at: 1000 });
      const v2 = revise(r.opId, { text: "two" }, { at: 2000 });
      const v3 = revise(v2.opId, { text: "three" }, { at: 3000 });
      const other = remember({ text: "other" }, { at: 1500 });
      await apply(store, r, v2, v3, other);
      await apply(store, forget(v2.opId, [v2.opId], { at: 4000 }));

      const chain = await store.memories.chain(v3.opId);
      expect(chain.map((m) => m.id)).toEqual([r.opId, v2.opId, v3.opId]);
      // Forgetting v2 removes it and its descendant; the original becomes the head again.
      expect(chain.map((m) => m.status)).toEqual(["live", "forgotten", "forgotten"]);
      expect((await store.memories.chain(other.opId)).map((m) => m.id)).toEqual([other.opId]);
      expect(await store.memories.chain("0197a000-0000-7000-8000-000000000000")).toEqual([]);
    });

    describe("contextCandidates", () => {
      it("orders pinned, then use count, then last activity, then newest, and limits afterwards", async () => {
        const store = await open();
        const pinned = remember({ text: "pinned" }, { at: 1000 });
        const heavy = remember({ text: "heavy" }, { at: 1100 });
        const light = remember({ text: "light" }, { at: 1200 });
        const lightLater = remember({ text: "lightLater" }, { at: 1050 });
        const newer = remember({ text: "newer" }, { at: 1400 });
        const older = remember({ text: "older" }, { at: 1300 });
        const otherScope = remember({ text: "elsewhere", scope: OTHER_REPO }, { at: 1500 });
        await apply(store, pinned, heavy, light, lightLater, newer, older, otherScope);
        await apply(store, pin(pinned.opId, true, { at: 2000 }));
        await store.usage.recordUsage([heavy.opId], 100);
        await store.usage.recordUsage([heavy.opId], 200);
        await store.usage.recordUsage([light.opId], 150);
        await store.usage.recordUsage([lightLater.opId], 900);

        const all = await store.memories.contextCandidates([REPO], 10);
        expect(all.map((m) => m.id)).toEqual(
          [pinned, heavy, lightLater, light, newer, older].map((o) => o.opId),
        );
        const two = await store.memories.contextCandidates([REPO], 2);
        expect(two.map((m) => m.id)).toEqual([pinned.opId, heavy.opId]);
      });

      it("applies every tie level before the limit: any limit gives a prefix of the full order", async () => {
        const store = await open();
        const created = (text: string, at: number, createdAt: number) => remember({ text }, { at, createdAt });
        const pinnedUsed = created("pinnedUsed", 1000, 1000);
        const pinnedIdle = created("pinnedIdle", 1010, 1100);
        const mostUsed = created("mostUsed", 1020, 1000);
        const twiceUsed = created("twiceUsed", 1030, 1000);
        const usedLater = created("usedLater", 1040, 1000);
        const usedEarlier = created("usedEarlier", 1050, 1000);
        const newerCreated = created("newerCreated", 1060, 3000);
        const olderCreated = created("olderCreated", 1070, 2000);
        const tieNewer = created("tieNewer", 1090, 500);
        const tieOlder = created("tieOlder", 1080, 500);
        const expected = [
          pinnedUsed, pinnedIdle, mostUsed, twiceUsed, usedLater, usedEarlier,
          newerCreated, olderCreated, tieNewer, tieOlder,
        ].map((o) => o.opId);
        await apply(store, tieOlder, usedEarlier, pinnedIdle, olderCreated, mostUsed, tieNewer, newerCreated, twiceUsed, usedLater, pinnedUsed);
        await apply(store, pin(pinnedUsed.opId, true, { at: 2000 }), pin(pinnedIdle.opId, true, { at: 2010 }));
        for (const [op, times] of [[pinnedUsed, 2], [mostUsed, 3], [twiceUsed, 2]] as const) {
          for (let i = 0; i < times; i++) await store.usage.recordUsage([op.opId], 10 + i);
        }
        await store.usage.recordUsage([usedLater.opId], 900);
        await store.usage.recordUsage([usedEarlier.opId], 500);

        for (let limit = 1; limit <= expected.length; limit++) {
          const got = await store.memories.contextCandidates([REPO], limit);
          expect(got.map((m) => m.id)).toEqual(expected.slice(0, limit));
        }
      });

      it("rejects a limit below 1 with RangeError", async () => {
        const store = await open();
        await expect(store.memories.contextCandidates([REPO], 0)).rejects.toBeInstanceOf(RangeError);
      });
    });
  });
}
