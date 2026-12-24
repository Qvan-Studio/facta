import { beforeEach, describe, expect, it } from "vitest";
import { sortByOrderKey } from "../../../src/core/op/order.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { componentOf, opRefs } from "../../../src/core/reduce/index.ts";
import {
  deviceAdd,
  forget,
  groupSetting,
  keyEpoch,
  remember,
  resetOpBuilders,
  revise,
  supersede,
  testDeviceId,
} from "../../support/ops.ts";
import { useStores, type MakeStore } from "../harness.ts";
import type { Store } from "../../../src/core/ports/index.ts";

const devA = testDeviceId("dev-a");
const devB = testDeviceId("dev-b");
const devC = testDeviceId("dev-c");

/**
 * Appends `ops` to the op log in one transaction, with no materialization: this group covers
 * only `tx.ops.*`, `Store.ops.*` and `Store.settings.*`. Cases that need `applyOpsInTx` or
 * `Store.memories.*` live in materialize.ts. Returns each append's result in order.
 */
function append(store: Store, ...ops: readonly Op[]): Promise<("inserted" | "duplicate")[]> {
  return store.transact((tx) => ops.map((op) => tx.ops.append(op)));
}

/** What `tx.ops.component(op)` returns for `op` after `all` were applied. */
function txComponent(store: Store, op: Op): Promise<Op[]> {
  return store.transact((tx) => tx.ops.component(op));
}

export function opLogContract(makeStore: MakeStore): void {
  describe("op log", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    it("appends idempotently: a second append of the same opId is a duplicate and stores one op", async () => {
      const store = await open();
      const r = remember();
      expect(await append(store, r)).toEqual(["inserted"]);

      expect(await append(store, r)).toEqual(["duplicate"]);

      expect((await store.ops.since({}, 1000)).ops).toHaveLength(1);
      expect(await store.transact((tx) => tx.ops.append(r))).toBe("duplicate");
    });

    describe("component and forComponent", () => {
      async function expectSameAsComponentOf(store: Store, all: readonly Op[], seed: Op): Promise<void> {
        const expected = componentOf(seed, all);
        expect(expected.length).toBeGreaterThan(0);
        expect((await txComponent(store, seed)).map((o) => o.opId)).toEqual(expected.map((o) => o.opId));
        const [ref] = opRefs(seed);
        expect((await store.ops.forComponent(ref ?? "")).map((o) => o.opId)).toEqual(expected.map((o) => o.opId));
      }

      it("return a chain's ops in order-key order, like componentOf", async () => {
        const store = await open();
        const other = remember({ text: "unrelated" });
        const r = remember();
        const v2 = revise(r.opId);
        const v3 = revise(v2.opId);
        await append(store, other, r, v2, v3);
        await expectSameAsComponentOf(store, [other, r, v2, v3], v2);
        expect((await store.ops.forComponent(v3.opId)).map((o) => o.opId)).toEqual([r.opId, v2.opId, v3.opId]);
      });

      it("return both chains after a Supersede merge", async () => {
        const store = await open();
        const a = remember({ text: "a" });
        const a2 = revise(a.opId);
        const b = remember({ text: "b" });
        const link = supersede(a2.opId, b.opId);
        await append(store, a, a2, b);
        await append(store, link);
        await expectSameAsComponentOf(store, [a, a2, b, link], b);
        expect((await store.ops.forComponent(a.opId)).map((o) => o.opId)).toHaveLength(4);
      });

      it("keep the ops of a link a Forget dropped", async () => {
        const store = await open();
        const a = remember({ text: "a" });
        const b = remember({ text: "b" });
        const link = supersede(a.opId, b.opId);
        const f = forget(a.opId, [a.opId]);
        await append(store, a, b, link, f);
        await expectSameAsComponentOf(store, [a, b, link, f], f);
        expect((await store.ops.forComponent(b.opId)).map((o) => o.opId)).toEqual(
          sortByOrderKey([a, b, link, f]).map((o) => o.opId),
        );
      });

      it("give [] for a group op and for an unknown id", async () => {
        const store = await open();
        const g = groupSetting("trim");
        await append(store, g);
        expect(await txComponent(store, g)).toEqual([]);
        expect(await store.ops.forComponent("0197a000-0000-7000-8000-000000000000")).toEqual([]);
      });
    });

    it("dropBody clears the content part, keeps the structure and header, and is idempotent", async () => {
      const store = await open();
      const r = remember({ text: "Use pnpm here" });
      await append(store, r);
      expect((await store.ops.header(r.opId))?.contentDropped).toBe(false);

      await store.transact((tx) => tx.ops.dropBody(r.opId));

      const stored = (await store.ops.since({}, 10)).ops.find((o) => o.opId === r.opId);
      expect(stored).toMatchObject({ opId: r.opId, content: null, structure: r.structure });
      expect((await store.ops.header(r.opId))?.contentDropped).toBe(true);
      // Idempotent, and an unknown opId is a no-op.
      await store.transact((tx) => tx.ops.dropBody(r.opId));
      await store.transact((tx) => tx.ops.dropBody("0197a000-0000-7000-8000-000000000000"));
      expect((await store.ops.header(r.opId))?.contentDropped).toBe(true);
      expect(await store.ops.frontier()).toEqual({ [r.deviceId]: r.hlc });
    });

    describe("frontier and since", () => {
      it("frontier is {} when empty and the max HLC per device otherwise", async () => {
        const store = await open();
        expect(await store.ops.frontier()).toEqual({});
        const a1 = remember({}, { at: 1000, device: devA });
        const a2 = remember({}, { at: 3000, device: devA });
        const b1 = remember({}, { at: 2000, device: devB });
        await append(store, a2, a1, b1);
        expect(await store.ops.frontier()).toEqual({ [devA]: a2.hlc, [devB]: b1.hlc });
      });

      it("since returns only ops after the frontier, in order, with `more`", async () => {
        const store = await open();
        const ops = [1000, 2000, 3000, 4000].map((at) => remember({ text: `m${at}` }, { at, device: devA }));
        await append(store, ...ops);
        const [o1, o2, o3, o4] = ops as [Op, Op, Op, Op];

        const all = await store.ops.since({}, 10);
        expect(all.ops.map((o) => o.opId)).toEqual(ops.map((o) => o.opId));
        expect(all.more).toBe(false);

        const after = await store.ops.since({ [devA]: o2.hlc }, 10);
        expect(after.ops.map((o) => o.opId)).toEqual([o3.opId, o4.opId]);

        const limited = await store.ops.since({ [devA]: o1.hlc }, 2);
        expect(limited.ops.map((o) => o.opId)).toEqual([o2.opId, o3.opId]);
        expect(limited.more).toBe(true);
        expect((await store.ops.since({ [devA]: o1.hlc }, 3)).more).toBe(false);
      });

      it("treats a device with no frontier entry as 'everything'", async () => {
        const store = await open();
        const a = remember({}, { at: 1000, device: devA });
        const b = remember({}, { at: 500, device: devB });
        await append(store, a, b);
        const page = await store.ops.since({ [devA]: a.hlc }, 10);
        expect(page.ops.map((o) => o.opId)).toEqual([b.opId]);
      });

      it("pages 30 ops from 3 devices with limit 7, every op exactly once", async () => {
        const store = await open();
        const devices = [devA, devB, devC];
        const ops = Array.from({ length: 30 }, (_, i) =>
          remember({ text: `memory ${i}` }, { at: 1000 + i * 10, device: devices[i % 3] ?? devA }),
        );
        await append(store, ...ops);

        const seen: string[] = [];
        let frontier: Record<string, string> = {};
        for (let guard = 0; guard < 10; guard++) {
          const page = await store.ops.since(frontier, 7);
          seen.push(...page.ops.map((o) => o.opId));
          frontier = page.ops.reduce((f, o) => ({ ...f, [o.deviceId]: o.hlc }), frontier);
          if (!page.more) break;
        }
        expect(seen).toEqual(sortByOrderKey(ops).map((o) => o.opId));
        expect(new Set(seen).size).toBe(30);
      });

      it("rejects a limit outside 1..1000 with RangeError", async () => {
        const store = await open();
        await expect(store.ops.since({}, 0)).rejects.toBeInstanceOf(RangeError);
        await expect(store.ops.since({}, 1001)).rejects.toBeInstanceOf(RangeError);
      });
    });

    it("header reports author, signer, type, refs and contentDropped", async () => {
      const store = await open();
      const r = remember();
      const v2 = revise(r.opId);
      const noBody: Op = { ...remember({ text: "gone" }), content: null };
      const add = deviceAdd(devB, { device: devB, signer: devC });
      await append(store, r, v2, noBody, add);

      expect(await store.ops.header(v2.opId)).toEqual({
        opId: v2.opId,
        hlc: v2.hlc,
        deviceId: v2.deviceId,
        signerKey: null,
        type: "revise/v1",
        refs: [v2.opId, r.opId],
        contentDropped: false,
        bodyDropped: false,
      });
      expect(await store.ops.header(add.opId)).toMatchObject({
        deviceId: devB,
        signerKey: devC,
        type: "device-add/v1",
        refs: [],
        contentDropped: false,
      });
      // No content, but nothing was dropped: a snapshot may still bring it.
      expect(await store.ops.header(noBody.opId)).toMatchObject({ contentDropped: true, bodyDropped: false });
      await store.transact((tx) => tx.ops.dropBody(noBody.opId));
      expect(await store.ops.header(noBody.opId)).toMatchObject({ contentDropped: true, bodyDropped: true });
      expect(await store.ops.header("0197a000-0000-7000-8000-000000000000")).toBeNull();
    });

    it("groupOps returns every group op in order-key order and no memory op", async () => {
      const store = await open();
      const r = remember();
      const add = deviceAdd(devB, { at: 3000 });
      const epoch = keyEpoch([devA], { at: 2000 });
      const setting = groupSetting("trim", { at: 4000 });
      await append(store, r, add, setting, epoch);
      expect((await store.ops.groupOps()).map((o) => o.opId)).toEqual([epoch.opId, add.opId, setting.opId]);
    });

    describe("settings.historyRetention", () => {
      it("is null with no GroupSetting", async () => {
        const store = await open();
        await append(store, remember());
        expect(await store.settings.historyRetention()).toBeNull();
      });

      it("is the value of the highest-key GroupSetting, whatever the arrival order", async () => {
        const store = await open();
        const low = groupSetting("trim", { at: 1000 });
        const high = groupSetting("keep", { at: 2000 });
        await append(store, high);
        await append(store, low);
        expect(await store.settings.historyRetention()).toBe("keep");
      });
    });
  });
}
