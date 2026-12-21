import { beforeEach, describe, expect, it } from "vitest";
import type { MemoryId } from "../../../src/core/op/ids.ts";
import type { CursorPage, PruneCandidate, Store, TrimCandidateRow } from "../../../src/core/ports/index.ts";
import {
  expire,
  forget,
  pin,
  remember,
  resetOpBuilders,
  revise,
  supersede,
  testDeviceId,
  touch,
  trim,
} from "../../support/ops.ts";
import { apply, useStores, type MakeStore } from "../harness.ts";

const devLow = testDeviceId("dev-a");
const devHigh = testDeviceId("dev-b");

interface Paged<T> {
  readonly items: readonly T[];
  readonly cursor: string | null;
}

async function collect<T>(
  read: (page: CursorPage) => Promise<Paged<T>>,
  limit: number,
): Promise<{ items: T[]; pages: number }> {
  const items: T[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page: Paged<T> = await read({ cursor, limit });
    items.push(...page.items);
    cursor = page.cursor;
    pages += 1;
  } while (cursor !== null && pages < 100);
  return { items, pages };
}

const ascending = (ids: readonly string[]): string[] => [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

interface SeedIds {
  readonly manual: MemoryId;
  readonly used: MemoryId;
  readonly surfaced: MemoryId;
  readonly pinned: MemoryId;
  readonly stale: MemoryId;
  readonly base: MemoryId;
  readonly rev: MemoryId;
  readonly head: MemoryId;
  readonly forkBase: MemoryId;
  readonly forkLo: MemoryId;
  readonly forkHi: MemoryId;
  readonly gone: MemoryId;
}

/** One of each chain shape prune reads must tell apart. Returns the ids the tests assert on. */
async function seed(store: Store): Promise<SeedIds> {
  const manual = remember({ text: "manual" }, { at: 1000, source: "manual" });
  const used = remember({ text: "used" }, { at: 1100 });
  const surfaced = remember({ text: "surfaced" }, { at: 1200 });
  const pinned = remember({ text: "pinned" }, { at: 1300 });
  const stale = remember({ text: "stale" }, { at: 1400 });
  const base = remember({ text: "base" }, { at: 1500 });
  const rev = revise(base.opId, { text: "base 2" }, { at: 2000 });
  const head = revise(rev.opId, { text: "base 3" }, { at: 3000 });
  const forkBase = remember({ text: "fork" }, { at: 1600 });
  const forkLo = revise(forkBase.opId, { text: "fork lo" }, { at: 2000, device: devLow });
  const forkHi = revise(forkBase.opId, { text: "fork hi" }, { at: 2000, device: devHigh });
  const gone = remember({ text: "gone" }, { at: 1700 });
  await apply(store, manual, used, surfaced, pinned, stale, base, rev, head, forkBase, forkLo, forkHi, gone);
  await apply(
    store,
    touch(used.opId, "used", { at: 4000 }),
    touch(surfaced.opId, "surfaced", { at: 5000 }),
    pin(pinned.opId, true, { at: 4100 }),
    expire(stale.opId, 3500, { at: 9000 }),
    trim(rev.opId, { at: 4200 }),
    forget(gone.opId, [gone.opId], { at: 4300 }),
  );
  return {
    manual: manual.opId,
    used: used.opId,
    surfaced: surfaced.opId,
    pinned: pinned.opId,
    stale: stale.opId,
    base: base.opId,
    rev: rev.opId,
    head: head.opId,
    forkBase: forkBase.opId,
    forkLo: forkLo.opId,
    forkHi: forkHi.opId,
    gone: gone.opId,
  };
}

export function pruneReadsContract(makeStore: MakeStore): void {
  describe("prune and trim reads", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    it("pruneCandidates pages over every chain once with the keeper facts and expiry", async () => {
      const store = await open();
      const id = await seed(store);

      const { items, pages } = await collect((page) => store.memories.pruneCandidates(page), 3);

      expect(pages).toBeGreaterThan(1);
      const heads = [id.manual, id.used, id.surfaced, id.pinned, id.stale, id.head, id.forkHi];
      expect(items.map((c) => c.chainId)).toEqual(ascending(heads));
      const of = (chainId: string): PruneCandidate | undefined => items.find((c) => c.chainId === chainId);
      expect(of(id.manual)?.keeper).toEqual({
        pinned: false,
        manual: true,
        hasUsedTouch: false,
        createdAt: 1000,
        lastSurfacedTouchAt: null,
      });
      expect(of(id.used)?.keeper).toMatchObject({ hasUsedTouch: true, manual: false, lastSurfacedTouchAt: null });
      expect(of(id.surfaced)?.keeper).toMatchObject({ hasUsedTouch: false, lastSurfacedTouchAt: 5000 });
      expect(of(id.pinned)?.keeper.pinned).toBe(true);
      expect(of(id.head)).toMatchObject({ expired: false, keeper: { createdAt: 3000 } });
      expect(items.filter((c) => c.expired).map((c) => c.chainId)).toEqual([id.stale]);
    });

    it("trimCandidates pages over every non-head version once with trim, forget and fork facts", async () => {
      const store = await open();
      const id = await seed(store);

      const { items } = await collect((page) => store.memories.trimCandidates(page), 2);

      const nonHeads = [id.base, id.rev, id.forkBase, id.forkLo, id.gone];
      expect(items.map((r) => r.versionId)).toEqual(ascending(nonHeads));
      const of = (versionId: string): TrimCandidateRow | undefined => items.find((r) => r.versionId === versionId);
      expect(of(id.rev)).toEqual({
        versionId: id.rev,
        creatingOpId: id.rev,
        isHead: false,
        createdAt: 2000,
        trimmed: true,
        forgotten: false,
        forkDemoted: false,
      });
      expect(of(id.base)).toMatchObject({ trimmed: false, forgotten: false, forkDemoted: false, createdAt: 1500 });
      expect(of(id.gone)).toMatchObject({ forgotten: true, trimmed: false });
      expect(of(id.forkLo)).toMatchObject({ forkDemoted: true, forgotten: false });
    });

    it("follows a Supersede merge: one chain row per surviving head", async () => {
      const store = await open();
      const a = remember({ text: "a" }, { at: 1000 });
      const b = remember({ text: "b" }, { at: 1100 });
      await apply(store, a, b);
      expect((await store.memories.pruneCandidates({ cursor: null, limit: 10 })).items).toHaveLength(2);
      await apply(store, supersede(a.opId, b.opId, { at: 2000 }));

      const page = await store.memories.pruneCandidates({ cursor: null, limit: 10 });
      expect(page.items.map((c) => c.chainId)).toEqual([b.opId]);
      expect(page.cursor).toBeNull();
    });

    it("returns an empty page with a null cursor on an empty store", async () => {
      const store = await open();
      expect(await store.memories.pruneCandidates({ cursor: null, limit: 5 })).toEqual({ items: [], cursor: null });
      expect(await store.memories.trimCandidates({ cursor: null, limit: 5 })).toEqual({ items: [], cursor: null });
    });

    it("rejects a limit outside 1..500 and a malformed cursor with RangeError", async () => {
      const store = await open();
      await expect(store.memories.pruneCandidates({ cursor: null, limit: 0 })).rejects.toBeInstanceOf(RangeError);
      await expect(store.memories.trimCandidates({ cursor: null, limit: 501 })).rejects.toBeInstanceOf(RangeError);
      await expect(store.memories.pruneCandidates({ cursor: "%%%", limit: 5 })).rejects.toBeInstanceOf(RangeError);
    });
  });
}
