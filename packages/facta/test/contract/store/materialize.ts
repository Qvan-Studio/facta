import { beforeEach, describe, expect, it } from "vitest";
import { expire, forget, pin, remember, resetOpBuilders, revise, supersede, touch } from "../../support/ops.ts";
import { TEST_FINGERPRINT, unitVector } from "../../support/vectors.ts";
import { apply, useStores, type MakeStore } from "../harness.ts";

const REPO = "repo:acme/widgets" as const;
const SCOPES = [REPO];
const X = unitVector({ 0: 1 });
const query = { vector: X, fingerprint: TEST_FINGERPRINT };

export function materializeContract(makeStore: MakeStore): void {
  describe("materialization through applyOpsInTx", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    it("a duplicate apply re-reduces nothing and leaves the materialized rows unchanged", async () => {
      const store = await open();
      const r = remember();
      expect(await apply(store, r)).toMatchObject({ inserted: [r.opId], duplicates: [] });
      const before = await store.memories.get(r.opId);

      const again = await apply(store, r);

      expect(again).toMatchObject({ inserted: [], duplicates: [r.opId], states: [] });
      expect((await store.ops.since({}, 1000)).ops).toHaveLength(1);
      expect(await store.memories.get(r.opId)).toEqual(before);
    });

    it("drops the content part of a forgotten version and keeps the op", async () => {
      const store = await open();
      const r = remember({ text: "Use pnpm here" });
      const f = forget(r.opId, [r.opId]);
      await apply(store, r);
      expect((await store.ops.header(r.opId))?.contentDropped).toBe(false);

      await apply(store, f);

      const stored = (await store.ops.since({}, 10)).ops.find((o) => o.opId === r.opId);
      expect(stored).toMatchObject({ opId: r.opId, content: null, structure: r.structure });
      expect((await store.ops.header(r.opId))?.contentDropped).toBe(true);
      // Idempotent, and an unknown opId is a no-op.
      await store.transact((tx) => tx.ops.dropBody(r.opId));
      await store.transact((tx) => tx.ops.dropBody("0197a000-0000-7000-8000-000000000000"));
      expect((await store.ops.header(r.opId))?.contentDropped).toBe(true);
    });

    it("a Revise supersedes the old version and hides it from every search", async () => {
      const store = await open();
      const r = remember({ text: "Use pnpm in this repo" });
      await apply(store, r);
      await store.vectors.set(r.opId, TEST_FINGERPRINT, X);
      const v2 = revise(r.opId, { text: "Use pnpm in this repo always" });
      await apply(store, v2);
      await store.vectors.set(v2.opId, TEST_FINGERPRINT, X);

      expect((await store.memories.get(r.opId))?.status).toBe("superseded");
      expect((await store.memories.get(v2.opId))?.status).toBe("live");
      expect((await store.memories.heads({}, { limit: 10 })).items.map((m) => m.id)).toEqual([v2.opId]);
      const text = await store.memories.hybridSearch({ text: "pnpm", vector: query, scopes: SCOPES, k: 10 });
      expect(text.map((c) => c.id)).toEqual([v2.opId]);
      expect((await store.memories.nearest(query, SCOPES, 10)).map((h) => h.id)).toEqual([v2.opId]);
      expect((await store.memories.nearestInScope(REPO, query, 10)).map((h) => h.id)).toEqual([v2.opId]);
      expect((await store.memories.contextCandidates(SCOPES, 10)).map((m) => m.id)).toEqual([v2.opId]);
    });

    it("keeps a superseded version's vector, so it is searchable again when it becomes the head", async () => {
      const store = await open();
      const r = remember({ text: "Use pnpm in this repo" });
      await apply(store, r);
      await store.vectors.set(r.opId, TEST_FINGERPRINT, X);
      const v2 = revise(r.opId, { text: "Use pnpm in this repo always" });
      await apply(store, v2);
      expect(await store.memories.nearest(query, SCOPES, 10)).toEqual([]);

      await apply(store, forget(v2.opId, [v2.opId]));

      expect((await store.memories.get(r.opId))?.status).toBe("live");
      expect((await store.memories.nearest(query, SCOPES, 10)).map((h) => h.id)).toEqual([r.opId]);
      expect(await store.vectors.pending(TEST_FINGERPRINT, 10)).toEqual([]);
    });

    it("a Supersede merges two chains into one component with the lower key as root", async () => {
      const store = await open();
      const a = remember({ text: "a" });
      const b = remember({ text: "b" });
      await apply(store, a, b);
      await apply(store, supersede(a.opId, b.opId));

      const [rowA, rowB] = [await store.memories.get(a.opId), await store.memories.get(b.opId)];
      expect(rowA).toMatchObject({ status: "superseded", componentId: a.opId, successorId: b.opId });
      expect(rowB).toMatchObject({ status: "live", componentId: a.opId });
      expect((await store.memories.chain(b.opId)).map((m) => m.id)).toEqual([a.opId, b.opId]);
      expect((await store.memories.heads({}, { limit: 10 })).items.map((m) => m.id)).toEqual([b.opId]);
    });

    it("a Forget clears content and head, keeps the rows for blame and removes the memory from search", async () => {
      const store = await open();
      const r = remember({ text: "Use pnpm in this repo" });
      const v2 = revise(r.opId, { text: "Use pnpm in this repo always" });
      await apply(store, r, v2);
      await store.vectors.set(v2.opId, TEST_FINGERPRINT, X);
      const f = forget(r.opId, [r.opId, v2.opId]);
      await apply(store, f);

      for (const id of [r.opId, v2.opId]) {
        expect(await store.memories.get(id)).toMatchObject({
          status: "forgotten",
          content: null,
          headId: null,
          forgottenBy: f.opId,
          pinned: false,
        });
        expect((await store.ops.header(id))?.contentDropped).toBe(true);
      }
      expect((await store.memories.chain(r.opId)).map((m) => m.status)).toEqual(["forgotten", "forgotten"]);
      expect((await store.memories.heads({ statuses: ["live", "expired"] }, { limit: 10 })).items).toEqual([]);
      expect(await store.memories.hybridSearch({ text: "pnpm", vector: query, scopes: SCOPES, k: 10 })).toEqual([]);
      expect(await store.memories.nearest(query, SCOPES, 10)).toEqual([]);
      expect(await store.vectors.backlog(TEST_FINGERPRINT)).toBe(0);
    });

    it("a Forget that drops a Supersede link leaves the other chain live", async () => {
      const store = await open();
      const a = remember({ text: "a" });
      const b = remember({ text: "b" });
      await apply(store, a, b, supersede(a.opId, b.opId));
      await apply(store, forget(a.opId, [a.opId]));

      expect((await store.memories.get(a.opId))?.status).toBe("forgotten");
      expect((await store.memories.get(b.opId))?.status).toBe("live");
      expect((await store.memories.heads({}, { limit: 10 })).items.map((m) => m.id)).toEqual([b.opId]);
      expect((await store.memories.chain(b.opId)).map((m) => m.id)).toEqual([a.opId, b.opId]);
    });

    it("an Expire makes the head 'expired' and a later Touch revives it", async () => {
      const store = await open();
      const r = remember({ text: "Use pnpm in this repo" }, { at: 1000 });
      await apply(store, r, expire(r.opId, 5000, { at: 6000 }));

      expect((await store.memories.get(r.opId))?.status).toBe("expired");
      expect((await store.memories.heads({}, { limit: 10 })).items).toEqual([]);
      expect((await store.memories.heads({ statuses: ["expired"] }, { limit: 10 })).items).toHaveLength(1);
      expect(await store.memories.hybridSearch({ text: "pnpm", vector: null, scopes: SCOPES, k: 10 })).toEqual([]);

      await apply(store, touch(r.opId, "used", { at: 7000 }));

      expect((await store.memories.get(r.opId))?.status).toBe("live");
      expect((await store.memories.heads({}, { limit: 10 })).items.map((m) => m.id)).toEqual([r.opId]);
    });

    it("a Pin marks the chain's rows pinned and a re-reduce keeps the vectors", async () => {
      const store = await open();
      const r = remember({ text: "Use pnpm in this repo" });
      await apply(store, r);
      await store.vectors.set(r.opId, TEST_FINGERPRINT, X);

      await apply(store, pin(r.opId, true));

      expect((await store.memories.get(r.opId))?.pinned).toBe(true);
      expect((await store.memories.heads({ pinned: true }, { limit: 10 })).items).toHaveLength(1);
      expect((await store.memories.nearest(query, SCOPES, 10)).map((h) => h.id)).toEqual([r.opId]);
      expect(await store.vectors.backlog(TEST_FINGERPRINT)).toBe(0);
    });

    it("a late Remember joins the early op that named it", async () => {
      const store = await open();
      const r = remember({ text: "Use pnpm in this repo" }, { at: 1000 });
      await apply(store, pin(r.opId, true, { at: 2000 }));
      expect(await store.memories.get(r.opId)).toBeNull();

      await apply(store, r);

      expect(await store.memories.get(r.opId)).toMatchObject({ status: "live", pinned: true });
    });
  });
}
