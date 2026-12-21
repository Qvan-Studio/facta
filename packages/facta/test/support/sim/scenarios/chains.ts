import * as fc from "fast-check";
import { expect } from "vitest";
import type { MemorySource, Op } from "../../../../src/core/op/types.ts";
import { pin, remember, revise, supersede, trim } from "../../ops.ts";
import type { ReplicaView } from "../view.ts";
import {
  authorArb,
  byKey,
  chainHolding,
  defineScenario,
  findComponent,
  highest,
  lowest,
  offsetArb,
  sourceArb,
  versionOf,
  type Author,
  type Stamper,
} from "./types.ts";

/** An author and a time offset: where a drawn op comes from and roughly when. */
const whenArb = fc.record({ by: authorArb, at: offsetArb });
type When = { readonly by: Author; readonly at: number };

const ids = (ops: readonly Op[]): string[] => ops.map((op) => op.opId);

// ---- fork ----------------------------------------------------------------------------------

interface Fork {
  readonly root: Op;
  readonly x: Op;
  readonly y: Op;
  readonly head: Op;
  readonly demoted: Op;
}

const forkDraw = fc.record({ root: whenArb, x: whenArb, y: whenArb, source: sourceArb });
type ForkDraw = { root: When; x: When; y: When; source: MemorySource };

/** R, then two Revises of R that do not depend on each other: their order is the drawn offsets. */
function buildFork(d: ForkDraw, stamp: Stamper): Fork {
  const root = remember({ text: "fork root" }, { ...stamp(d.root.by, d.root.at), source: d.source });
  const x = revise(root.opId, { text: "fork x" }, stamp(d.x.by, d.x.at, [root]));
  const y = revise(root.opId, { text: "fork y" }, stamp(d.y.by, d.y.at, [root]));
  const [demoted, head] = byKey([x, y]);
  return { root, x, y, head: head!, demoted: demoted! };
}

function expectFork(view: ReplicaView, f: Fork): void {
  const component = findComponent(view, f.root.opId);
  const inOrder = ids(byKey([f.root, f.x, f.y]));
  expect(component.versions.map((v) => v.id)).toStrictEqual(inOrder);
  expect(component.chains).toHaveLength(1);
  const chain = chainHolding(component, f.root.opId);
  expect(chain.headId).toBe(f.head.opId);
  expect(chain.versionIds).toStrictEqual(inOrder);
  expect(chain.forks).toStrictEqual([{ winnerId: f.head.opId, demotedId: f.demoted.opId }]);
  expect(versionOf(component, f.demoted.opId)).toMatchObject({
    status: "superseded",
    forkDemoted: true,
    successorId: f.head.opId,
  });
  expect(versionOf(component, f.head.opId)).toMatchObject({ status: "live", forkDemoted: false, successorId: null });
  expect(versionOf(component, f.root.opId)).toMatchObject({
    status: "superseded",
    forkDemoted: false,
    successorId: f.head.opId,
  });
}

export const fork = defineScenario({ title: "Two successors of one head (`Revise` on two offline devices)", code: 1 }, forkDraw, (d, stamp) => {
  const f = buildFork(d, stamp);
  return { ops: [f.root, f.x, f.y], reservedIds: ids([f.root, f.x, f.y]), expect: (view) => expectFork(view, f) };
});

const forkTrimDraw = fc.record({
  fork: forkDraw,
  trims: fc.array(whenArb, { minLength: 1, maxLength: 2 }),
});

export const forkTrim = defineScenario({ title: "Fork: two successors of one head", code: 12 }, forkTrimDraw, (d, stamp) => {
  const f = buildFork(d.fork, stamp);
  const trims = d.trims.map((t) => trim(f.demoted.opId, stamp(t.by, t.at, [f.x, f.y])));
  return {
    ops: [f.root, f.x, f.y, ...trims],
    reservedIds: ids([f.root, f.x, f.y]),
    expect: (view) => {
      expectFork(view, f);
      const component = findComponent(view, f.root.opId);
      expect(versionOf(component, f.demoted.opId)).toMatchObject({ trimmedBy: lowest(trims).opId, content: null });
      expect(versionOf(component, f.head.opId).content).not.toBeNull();
      expect(component.contentToDrop).toStrictEqual([f.demoted.opId]);
    },
  };
});

// ---- two memories joined by Supersede ------------------------------------------------------

const pairDraw = fc.record({ m1: whenArb, m2: whenArb });

function expectJoinedPair(view: ReplicaView, m1: Op, m2: Op, head: Op): ReturnType<typeof findComponent> {
  const component = findComponent(view, m1.opId);
  const inOrder = ids(byKey([m1, m2]));
  expect(component.versions.map((v) => v.id)).toStrictEqual(inOrder);
  expect(component.chains).toHaveLength(1);
  const chain = chainHolding(component, m1.opId);
  expect(chain.headId).toBe(head.opId);
  expect(chain.versionIds).toStrictEqual(inOrder);
  expect(chain.forks).toStrictEqual([]);
  expect(component.droppedLinks).toStrictEqual([]);
  return component;
}

const nearDuplicatesDraw = fc.record({ pair: pairDraw, at: offsetArb });

export const nearDuplicates = defineScenario({ title: "Near-duplicates created on two offline devices", code: 2 }, nearDuplicatesDraw, (d, stamp) => {
  const m1 = remember({ text: "near duplicate one" }, stamp(d.pair.m1.by, d.pair.m1.at));
  const m2 = remember({ text: "near duplicate two" }, stamp(d.pair.m2.by, d.pair.m2.at));
  const newer = highest([m1, m2]);
  const newerBy = newer === m1 ? d.pair.m1.by : d.pair.m2.by;
  const older = newer === m1 ? m2 : m1;
  const link = supersede(older.opId, newer.opId, stamp(newerBy, d.at, [m1, m2]));
  return {
    ops: [m1, m2, link],
    reservedIds: ids([m1, m2]),
    expect: (view) => {
      const component = expectJoinedPair(view, m1, m2, newer);
      expect(versionOf(component, older.opId)).toMatchObject({ status: "superseded", successorId: newer.opId });
      expect(component.ignored).toStrictEqual([]);
    },
  };
});

const cycleDraw = fc.record({ pair: pairDraw, forward: whenArb, backward: whenArb });

export const supersedeCycle = defineScenario({ title: "`Supersede` that would create a cycle (`new` already precedes `old`)", code: 3 }, cycleDraw, (d, stamp) => {
  const m1 = remember({ text: "cycle one" }, stamp(d.pair.m1.by, d.pair.m1.at));
  const m2 = remember({ text: "cycle two" }, stamp(d.pair.m2.by, d.pair.m2.at));
  const forward = supersede(m1.opId, m2.opId, stamp(d.forward.by, d.forward.at, [m1, m2]));
  const backward = supersede(m2.opId, m1.opId, stamp(d.backward.by, d.backward.at, [m1, m2]));
  const applied = lowest([forward, backward]);
  const dropped = highest([forward, backward]);
  return {
    ops: [m1, m2, forward, backward],
    reservedIds: ids([m1, m2]),
    expect: (view) => {
      const head = applied.structure.new === m1.opId ? m1 : m2;
      const component = expectJoinedPair(view, m1, m2, head);
      expect(component.ignored).toStrictEqual([{ opId: dropped.opId, reason: "cycle" }]);
    },
  };
});

const duplicateDraw = fc.record({ pair: pairDraw, links: fc.array(whenArb, { minLength: 2, maxLength: 3 }) });

export const duplicateSupersede = defineScenario({ title: "The same `Supersede` pair emitted twice", code: 4 }, duplicateDraw, (d, stamp) => {
  const m1 = remember({ text: "twice one" }, stamp(d.pair.m1.by, d.pair.m1.at));
  const m2 = remember({ text: "twice two" }, stamp(d.pair.m2.by, d.pair.m2.at));
  const links = d.links.map((l) => supersede(m1.opId, m2.opId, stamp(l.by, l.at, [m1, m2])));
  const repeats = byKey(links).slice(1); // the lowest-key link is applied, the rest repeat it
  return {
    ops: [m1, m2, ...links],
    reservedIds: ids([m1, m2]),
    expect: (view) => {
      const component = expectJoinedPair(view, m1, m2, m2);
      expect(component.ignored).toStrictEqual(repeats.map((op) => ({ opId: op.opId, reason: "duplicate-link" })));
    },
  };
});

// ---- pins ----------------------------------------------------------------------------------

const pinRaceDraw = fc.record({ root: whenArb, pin: whenArb, next: whenArb, value: fc.boolean(), source: sourceArb });

export const pinRaceRevise = defineScenario({ title: "`Pin` racing `Revise`", code: 7 }, pinRaceDraw, (d, stamp) => {
  const root = remember({ text: "pin race root" }, stamp(d.root.by, d.root.at));
  const pinOp = pin(root.opId, d.value, stamp(d.pin.by, d.pin.at, [root]));
  const next = revise(root.opId, { text: "pin race next" }, { ...stamp(d.next.by, d.next.at, [root]), source: d.source });
  return {
    ops: [root, pinOp, next],
    reservedIds: ids([root, next]),
    expect: (view) => {
      const chain = chainHolding(findComponent(view, root.opId), root.opId);
      expect(chain.headId).toBe(next.opId);
      expect(chain.pinned).toBe(d.value);
      expect(chain.pinOpId).toBe(pinOp.opId);
    },
  };
});

const mergedPinsDraw = fc.record({
  a: whenArb,
  b: whenArb,
  pinA: fc.record({ when: whenArb, value: fc.boolean() }),
  pinB: fc.record({ when: whenArb, value: fc.boolean() }),
  link: whenArb,
  aIsOld: fc.boolean(),
});

export const mergedPins = defineScenario({ title: "Two components merged by `Supersede` with different pins", code: 10 }, mergedPinsDraw, (d, stamp) => {
  const a = remember({ text: "merged pins a" }, stamp(d.a.by, d.a.at));
  const b = remember({ text: "merged pins b" }, stamp(d.b.by, d.b.at));
  const pinA = pin(a.opId, d.pinA.value, stamp(d.pinA.when.by, d.pinA.when.at, [a]));
  const pinB = pin(b.opId, d.pinB.value, stamp(d.pinB.when.by, d.pinB.when.at, [b]));
  const [old, next] = d.aIsOld ? [a, b] : [b, a];
  const link = supersede(old.opId, next.opId, stamp(d.link.by, d.link.at, [a, b]));
  const winner = highest([pinA, pinB]);
  return {
    ops: [a, b, pinA, pinB, link],
    reservedIds: ids([a, b]),
    expect: (view) => {
      const component = findComponent(view, a.opId);
      expect(component.chains).toHaveLength(1);
      const chain = chainHolding(component, a.opId);
      expect(chain.headId).toBe(next.opId);
      expect(chain.pinOpId).toBe(winner.opId);
      expect(chain.pinned).toBe(winner === pinA ? d.pinA.value : d.pinB.value);
    },
  };
});
