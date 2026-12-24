import { beforeEach, describe, expect, it } from "vitest";
import { applyOpsInTx } from "../../src/app/apply-ops.ts";
import type { StoreTx } from "../../src/core/ports/index.ts";
import type { Op } from "../../src/core/op/types.ts";
import { componentOf } from "../../src/core/reduce/index.ts";
import type { ComponentState } from "../../src/core/reduce/index.ts";
import { forget, groupSetting, remember, resetOpBuilders, revise, touch } from "../support/ops.ts";

beforeEach(resetOpBuilders);

type Call = readonly [name: string, arg: string];

interface FakeTx {
  readonly tx: StoreTx;
  readonly calls: Call[];
  readonly replaced: ComponentState[];
}

/** Records every call; `component` is the real closure over the ops appended so far. */
function fakeTx(preloaded: readonly Op[] = []): FakeTx {
  const stored = new Map<string, Op>(preloaded.map((op) => [op.opId, op]));
  const calls: Call[] = [];
  const replaced: ComponentState[] = [];
  const tx: StoreTx = {
    // applyOpsInTx writes only these two, and only for content it dropped.
    sync: {
      queueRelayDelete: (opId: string, reasonOpId: string) => void calls.push(["queueRelayDelete", `${opId}<${reasonOpId}`]),
      clearContentGone: (opIds: readonly string[]) => void calls.push(["clearContentGone", opIds.join()]),
    } as unknown as StoreTx["sync"],
    ops: {
      append: (op) => {
        calls.push(["append", op.opId]);
        if (stored.has(op.opId)) return "duplicate";
        stored.set(op.opId, op);
        return "inserted";
      },
      forComponent: () => [],
      component: (op) => {
        calls.push(["component", op.opId]);
        return componentOf(op, [...stored.values()]);
      },
      dropBody: (opId) => {
        calls.push(["dropBody", opId]);
      },
      restoreBody: () => false,
      discardUnpushed: () => undefined, // applyOpsInTx never discards
    },
    memories: {
      replaceComponent: (state) => {
        calls.push(["replaceComponent", state.componentId]);
        replaced.push(state);
      },
    },
  };
  return { tx, calls, replaced };
}

const names = (calls: readonly Call[]): string[] => calls.map(([name]) => name);

describe("applyOpsInTx", () => {
  it("appends every op, then reduces and replaces the component once", () => {
    const r = remember();
    const v2 = revise(r.opId);
    const v3 = revise(v2.opId);
    const { tx, calls, replaced } = fakeTx();

    const result = applyOpsInTx(tx, [r, v2, v3]);

    expect(names(calls)).toEqual(["append", "append", "append", "component", "replaceComponent"]);
    expect(result.inserted).toEqual([r.opId, v2.opId, v3.opId]);
    expect(result.duplicates).toEqual([]);
    expect(result.states).toEqual(replaced);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.opIds).toEqual([r.opId, v2.opId, v3.opId]);
  });

  it("re-reduces each affected component once and separate components separately", () => {
    const a = remember({ text: "alpha" });
    const b = remember({ text: "beta" });
    const a2 = revise(a.opId);
    const { tx, calls, replaced } = fakeTx();

    const result = applyOpsInTx(tx, [a, b, a2]);

    expect(names(calls).filter((n) => n === "replaceComponent")).toHaveLength(2);
    expect(result.states.map((s) => s.componentId).sort()).toEqual([a.opId, b.opId].sort());
    expect(replaced.map((s) => s.opIds.length).sort()).toEqual([1, 2]);
  });

  it("does not re-reduce when every op is a duplicate", () => {
    const r = remember();
    const { tx, calls } = fakeTx([r]);

    const result = applyOpsInTx(tx, [r]);

    expect(names(calls)).toEqual(["append"]);
    expect(result).toEqual({ inserted: [], duplicates: [r.opId], states: [] });
  });

  it("re-reduces for the inserted op of a batch that also holds a duplicate", () => {
    const r = remember();
    const v2 = revise(r.opId);
    const { tx, replaced } = fakeTx([r]);

    const result = applyOpsInTx(tx, [r, v2]);

    expect(result.duplicates).toEqual([r.opId]);
    expect(result.inserted).toEqual([v2.opId]);
    expect(replaced).toHaveLength(1);
  });

  it("drops the body of every contentToDrop id before replacing the component", () => {
    const r = remember();
    const v2 = revise(r.opId);
    const f = forget(r.opId, [r.opId, v2.opId]);
    const { tx, calls, replaced } = fakeTx([r, v2]);

    applyOpsInTx(tx, [f]);

    expect(replaced[0]?.contentToDrop).toEqual([r.opId, v2.opId]);
    expect(calls.filter(([name]) => name === "dropBody").map(([, id]) => id)).toEqual([r.opId, v2.opId]);
    expect(calls.filter(([name]) => name === "queueRelayDelete").map(([, ids]) => ids)).toEqual([
      `${r.opId}<${f.opId}`,
      `${v2.opId}<${f.opId}`,
    ]);
    expect(names(calls)).toEqual([
      "append", "component", "dropBody", "dropBody", "queueRelayDelete", "queueRelayDelete", "clearContentGone",
      "replaceComponent",
    ]);
  });

  it("only appends a group op", () => {
    const g = groupSetting("trim");
    const { tx, calls } = fakeTx();

    const result = applyOpsInTx(tx, [g]);

    expect(names(calls)).toEqual(["append"]);
    expect(result.inserted).toEqual([g.opId]);
    expect(result.states).toEqual([]);
  });

  it("only appends an early op whose Remember has not arrived, and reduces once it does", () => {
    const r = remember();
    const t = touch(r.opId, "used");
    const early = fakeTx();

    const first = applyOpsInTx(early.tx, [t]);
    expect(names(early.calls)).toEqual(["append", "component"]);
    expect(first.states).toEqual([]);

    const second = applyOpsInTx(early.tx, [r]);
    expect(second.states).toHaveLength(1);
    expect(second.states[0]?.opIds).toEqual([r.opId, t.opId].sort());
  });

  it("does not mutate the ops it is given", () => {
    const r = remember();
    const ops = Object.freeze([r]);
    const { tx } = fakeTx();
    expect(() => applyOpsInTx(tx, ops)).not.toThrow();
  });
});
