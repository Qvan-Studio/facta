import * as fc from "fast-check";
import { expect } from "vitest";
import type { MemorySource, Op } from "../../../../src/core/op/types.ts";
import { forget, pin, remember, revise, supersede } from "../../ops.ts";
import {
  authorArb,
  byKey,
  defineScenario,
  findComponent,
  lowest,
  offsetArb,
  sourceArb,
  versionOf,
  type Author,
  type ComponentView,
  type Scenario,
  type Stamper,
} from "./types.ts";

const whenArb = fc.record({ by: authorArb, at: offsetArb });
type When = { readonly by: Author; readonly at: number };

type Draw<A> = A extends fc.Arbitrary<infer T> ? T : never;

const ids = (ops: readonly Op[]): string[] => ops.map((op) => op.opId);

/** Every id in `forgotten` is a forgotten version under Forget `by`: no head, successor or content. */
function expectForgotten(component: ComponentView, forgotten: readonly Op[], by: Op): void {
  for (const op of forgotten) {
    expect(versionOf(component, op.opId)).toMatchObject({
      status: "forgotten",
      headId: null,
      successorId: null,
      content: null,
      forgottenBy: by.opId,
    });
  }
  expect(component.contentToDrop).toStrictEqual(ids(byKey(forgotten)));
}

/** Supersede between `end` (in the forgotten chain) and `joined` (live), in the drawn direction. */
function joinLink(end: Op, joined: Op, joinedIsNew: boolean, when: When, stamp: Stamper, deps: readonly Op[]): Op {
  const [old, next] = joinedIsNew ? [end, joined] : [joined, end];
  return supersede(old.opId, next.opId, stamp(when.by, when.at, deps));
}

/** The Supersede was dropped, not applied: J stays the live head of a chain of its own. */
function expectDroppedJoin(component: ComponentView, link: Op, forgetOp: Op, joined: Op, history: readonly Op[]): void {
  const s = link.structure;
  if (s.type !== "supersede/v1") throw new Error("not a Supersede");
  expect(component.droppedLinks).toStrictEqual([{ opId: link.opId, old: s.old, new: s.new, forgetOpId: forgetOp.opId }]);
  expect(component.chains).toHaveLength(1);
  const chain = component.chains[0]!;
  expect(chain.headId).toBe(joined.opId);
  expect(chain.versionIds).toStrictEqual(ids(byKey(history)));
  expect(versionOf(component, joined.opId)).toMatchObject({ status: "live", forgottenBy: null });
  expect(versionOf(component, joined.opId).content).not.toBeNull();
}

// ---- Forget concurrent with Revise, Supersede or Pin ---------------------------------------

const concurrentDraw = fc.record({
  root: whenArb,
  v1: whenArb,
  forget: whenArb,
  other: fc.oneof(
    fc.record({ kind: fc.constant("revise" as const), when: whenArb, source: sourceArb }),
    fc.record({ kind: fc.constant("pin" as const), when: whenArb, value: fc.boolean(), onRoot: fc.boolean() }),
    fc.record({ kind: fc.constant("supersede" as const), j: whenArb, link: whenArb, jIsNew: fc.boolean() }),
  ),
});

type Built = Omit<Scenario, "row">;
type Concurrent = Draw<typeof concurrentDraw>["other"];
type Head = { readonly root: Op; readonly v1: Op; readonly forgetOp: Op };

function concurrentRevise(h: Head, other: Extract<Concurrent, { kind: "revise" }>, stamp: Stamper): Built {
  const v2 = revise(h.v1.opId, { text: "concurrent v2" }, { ...stamp(other.when.by, other.when.at, [h.v1]), source: other.source });
  return {
    ops: [h.root, h.v1, h.forgetOp, v2],
    reservedIds: ids([h.root, h.v1, v2]),
    expect: (view) => {
      const component = findComponent(view, h.root.opId);
      expectForgotten(component, [h.root, h.v1, v2], h.forgetOp);
      expect(component.chains).toStrictEqual([]);
      expect(component.forgottenConcurrent).toStrictEqual([{ forgetOpId: h.forgetOp.opId, versionId: v2.opId }]);
    },
  };
}

function concurrentPin(h: Head, other: Extract<Concurrent, { kind: "pin" }>, stamp: Stamper): Built {
  const target = other.onRoot ? h.root : h.v1;
  const pinOp = pin(target.opId, other.value, stamp(other.when.by, other.when.at, [target]));
  return {
    ops: [h.root, h.v1, h.forgetOp, pinOp],
    reservedIds: ids([h.root, h.v1]),
    expect: (view) => {
      const component = findComponent(view, h.root.opId);
      expectForgotten(component, [h.root, h.v1], h.forgetOp);
      expect(component.chains).toStrictEqual([]);
      expect(component.ignored).toStrictEqual([{ opId: pinOp.opId, reason: "target-forgotten" }]);
    },
  };
}

function concurrentSupersede(h: Head, other: Extract<Concurrent, { kind: "supersede" }>, stamp: Stamper): Built {
  const j = remember({ text: "concurrent joined" }, stamp(other.j.by, other.j.at));
  const link = joinLink(h.v1, j, other.jIsNew, other.link, stamp, [h.v1, j]);
  return {
    ops: [h.root, h.v1, h.forgetOp, j, link],
    reservedIds: ids([h.root, h.v1, j]),
    expect: (view) => {
      const component = findComponent(view, h.root.opId);
      expectForgotten(component, [h.root, h.v1], h.forgetOp);
      expectDroppedJoin(component, link, h.forgetOp, j, [j]);
      expect(component.forgottenConcurrent).toStrictEqual([]);
    },
  };
}

const FORGET_VS_CONCURRENT = "`Forget` concurrent with `Revise`, `Supersede` or `Pin` on the same chain";

export const forgetVsConcurrent = defineScenario({ title: FORGET_VS_CONCURRENT, code: 5 }, concurrentDraw, (d, stamp) => {
  const root = remember({ text: "concurrent root" }, stamp(d.root.by, d.root.at));
  const v1 = revise(root.opId, { text: "concurrent v1" }, stamp(d.v1.by, d.v1.at, [root]));
  const forgetOp = forget(root.opId, [root.opId, v1.opId], stamp(d.forget.by, d.forget.at, [root, v1]));
  const head = { root, v1, forgetOp };
  const other = d.other;
  if (other.kind === "revise") return concurrentRevise(head, other, stamp);
  if (other.kind === "pin") return concurrentPin(head, other, stamp);
  return concurrentSupersede(head, other, stamp);
});

// ---- Revise or Supersede after the chain was forgotten -------------------------------------

const afterForgetDraw = fc.record({
  root: whenArb,
  forget: whenArb,
  later: fc.oneof(
    fc.record({ kind: fc.constant("revise" as const), when: whenArb, source: sourceArb }),
    fc.record({ kind: fc.constant("supersede" as const), j: whenArb, link: whenArb, jIsNew: fc.boolean() }),
  ),
});

type Later = Draw<typeof afterForgetDraw>["later"];
type Forgotten = { readonly root: Op; readonly forgetOp: Op };

function lateRevise(f: Forgotten, later: Extract<Later, { kind: "revise" }>, stamp: Stamper): Built {
  const v = revise(f.root.opId, { text: "late revise" }, { ...stamp(later.when.by, later.when.at, [f.root, f.forgetOp]), source: later.source });
  return {
    ops: [f.root, f.forgetOp, v],
    reservedIds: ids([f.root, v]),
    expect: (view) => {
      const component = findComponent(view, f.root.opId);
      expectForgotten(component, [f.root, v], f.forgetOp);
      expect(component.chains).toStrictEqual([]);
      expect(component.forgottenConcurrent).toStrictEqual([{ forgetOpId: f.forgetOp.opId, versionId: v.opId }]);
    },
  };
}

function lateSupersede(f: Forgotten, later: Extract<Later, { kind: "supersede" }>, stamp: Stamper): Built {
  const j = remember({ text: "late joined" }, stamp(later.j.by, later.j.at));
  const link = joinLink(f.root, j, later.jIsNew, later.link, stamp, [f.root, f.forgetOp, j]);
  return {
    ops: [f.root, f.forgetOp, j, link],
    reservedIds: ids([f.root, j]),
    expect: (view) => {
      const component = findComponent(view, f.root.opId);
      expectForgotten(component, [f.root], f.forgetOp);
      expectDroppedJoin(component, link, f.forgetOp, j, [j]);
      expect(component.forgottenConcurrent).toStrictEqual([]);
    },
  };
}

const REVISE_AFTER_FORGET = "`Revise` or `Supersede` targeting an already-forgotten chain";

export const reviseAfterForget = defineScenario({ title: REVISE_AFTER_FORGET, code: 6 }, afterForgetDraw, (d, stamp) => {
  const root = remember({ text: "late root" }, stamp(d.root.by, d.root.at));
  const forgetOp = forget(root.opId, [root.opId], stamp(d.forget.by, d.forget.at, [root]));
  return d.later.kind === "revise" ? lateRevise({ root, forgetOp }, d.later, stamp) : lateSupersede({ root, forgetOp }, d.later, stamp);
});

// ---- Forget of an already-forgotten chain --------------------------------------------------

const twiceDraw = fc.record({ root: whenArb, forgets: fc.array(whenArb, { minLength: 2, maxLength: 3 }) });

export const forgetTwice = defineScenario({ title: "`Forget` of an already-forgotten chain", code: 8 }, twiceDraw, (d, stamp) => {
  const root = remember({ text: "forgotten twice" }, stamp(d.root.by, d.root.at));
  const forgets = d.forgets.map((f) => forget(root.opId, [root.opId], stamp(f.by, f.at, [root])));
  return {
    ops: [root, ...forgets],
    reservedIds: ids([root]),
    expect: (view) => {
      const component = findComponent(view, root.opId);
      expectForgotten(component, [root], lowest(forgets));
      expect(component.chains).toStrictEqual([]);
      expect(component.forgottenConcurrent).toStrictEqual([]);
      expect(component.ignored).toStrictEqual([]);
    },
  };
});

// ---- Forget concurrent with a Supersede that joins another memory --------------------------

const joinDraw = fc.record({
  root: whenArb,
  r1: whenArb,
  j0: whenArb,
  j: whenArb,
  link: whenArb,
  forget: whenArb,
  jIsNew: fc.boolean(),
  onRoot: fc.boolean(),
  source: fc.constantFrom<MemorySource>("manual", "agent", "extracted"),
});

export const forgetVsJoin = defineScenario(
  { title: "`Forget` concurrent with a `Supersede` that joins another memory to the chain", code: 9 },
  joinDraw,
  (d, stamp) => {
    const root = remember({ text: "join root" }, stamp(d.root.by, d.root.at));
    const r1 = revise(root.opId, { text: "join r1" }, stamp(d.r1.by, d.r1.at, [root]));
    const j0 = remember({ text: "join j0" }, { ...stamp(d.j0.by, d.j0.at), source: d.source });
    const j = revise(j0.opId, { text: "join j" }, stamp(d.j.by, d.j.at, [j0]));
    const end = d.onRoot ? root : r1;
    const link = joinLink(end, j, d.jIsNew, d.link, stamp, [end, j]);
    const forgetOp = forget(root.opId, [root.opId, r1.opId], stamp(d.forget.by, d.forget.at, [root, r1]));
    return {
      ops: [root, r1, j0, j, link, forgetOp],
      reservedIds: ids([root, r1, j0, j]),
      expect: (view) => {
        const component = findComponent(view, root.opId);
        expectForgotten(component, [root, r1], forgetOp);
        expectDroppedJoin(component, link, forgetOp, j, [j0, j]);
        expect(versionOf(component, j0.opId)).toMatchObject({ status: "superseded", successorId: j.opId });
        expect(component.forgottenConcurrent).toStrictEqual([]);
      },
    };
  },
);
