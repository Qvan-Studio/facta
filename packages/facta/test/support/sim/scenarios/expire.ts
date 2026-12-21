import * as fc from "fast-check";
import { expect } from "vitest";
import { isMemoryOp, type ExpireStructure, type MemorySource, type Op, type PinStructure, type TouchKind, type TouchStructure } from "../../../../src/core/op/types.ts";
import { expire, pin, remember, revise, supersede, touch, trim } from "../../ops.ts";
import { START_WALL_MS } from "../fixtures.ts";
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
  versionOf,
  wallOf,
  type Stamper,
} from "./types.ts";

const whenArb = fc.record({ by: authorArb, at: offsetArb });
/** Manual keeps a chain from expiring, so it is drawn less often than the sources that can expire. */
const expirableSourceArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant<MemorySource>("agent") },
  { weight: 3, arbitrary: fc.constant<MemorySource>("extracted") },
  { weight: 2, arbitrary: fc.constant<MemorySource>("manual") },
);
type Draw<A> = A extends fc.Arbitrary<infer T> ? T : never;
type When = Draw<typeof whenArb>;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_WALL = (ops: readonly Op[]): number => ops.reduce((max, op) => Math.max(max, wallOf(op)), -Infinity);

// ---- Expire and any later op on the chain --------------------------------------------------

/** A later op on the chain. `join` joins a new memory with two copies of the same Supersede: the
 *  lower-key copy is applied, the other repeats it and is ignored. `expire` is a second Expire. */
const laterArb = fc.oneof(
  fc.record({ kind: fc.constant("touch" as const), when: whenArb, touch: fc.constantFrom<TouchKind>("used", "surfaced") }),
  fc.record({ kind: fc.constant("pin" as const), when: whenArb, value: fc.boolean() }),
  fc.record({ kind: fc.constant("revise" as const), when: whenArb, source: expirableSourceArb }),
  fc.record({ kind: fc.constant("join" as const), j: whenArb, source: expirableSourceArb, link: whenArb, again: whenArb }),
  fc.record({ kind: fc.constant("trim" as const), when: whenArb }),
  fc.record({ kind: fc.constant("expire" as const), when: whenArb, delta: fc.integer({ min: -120_000, max: 120_000 }) }),
);
type Later = Draw<typeof laterArb>;

/** Where the cutoff sits: on the latest op that counts, on any op (counted or not), or far from all. */
const cutoffArb = fc.record({
  mode: fc.oneof(
    { weight: 4, arbitrary: fc.constant("latest-counted" as const) },
    { weight: 3, arbitrary: fc.constant("any-op" as const) },
    { weight: 1, arbitrary: fc.constant("far-before" as const) },
    { weight: 2, arbitrary: fc.constant("far-after" as const) },
  ),
  pick: fc.nat({ max: 1000 }),
  // exactly on the op (a wall equal to the cutoff revives), one ms either side, or somewhere near
  delta: fc.oneof(
    { weight: 4, arbitrary: fc.constant(0) },
    { weight: 2, arbitrary: fc.constantFrom(-1, 1) },
    { weight: 1, arbitrary: fc.integer({ min: -300_000, max: 300_000 }) },
  ),
});
type CutoffDraw = Draw<typeof cutoffArb>;

const expireRuleDraw = fc.record({
  root: whenArb,
  source: expirableSourceArb,
  firstPin: fc.oneof(
    { weight: 3, arbitrary: fc.constant(undefined) },
    { weight: 1, arbitrary: fc.record({ when: whenArb, value: fc.boolean() }) },
  ),
  later: fc.array(laterArb, { minLength: 0, maxLength: 3 }),
  expire: whenArb,
  cutoff: cutoffArb,
});

interface Chain {
  readonly ops: readonly Op[]; // every op built so far
  readonly counted: readonly Op[]; // versions, applied Supersedes, Pins and Touches
  readonly ignored: readonly Op[]; // repeated Supersedes: the reducer drops them, so they never count
  readonly sources: readonly MemorySource[];
  readonly pins: readonly Op<PinStructure>[];
  readonly touches: readonly Op<TouchStructure>[];
  readonly secondExpires: readonly { readonly when: When; readonly delta: number }[];
}

const withOp = (c: Chain, op: Op): Chain => ({ ...c, ops: [...c.ops, op] });
const withCounted = (c: Chain, op: Op): Chain => ({ ...withOp(c, op), counted: [...c.counted, op] });

function addLater(chain: Chain, root: Op, later: Later, stamp: Stamper): Chain {
  switch (later.kind) {
    case "touch": {
      const op = touch(root.opId, later.touch, stamp(later.when.by, later.when.at, [root]));
      return { ...withCounted(chain, op), touches: [...chain.touches, op] };
    }
    case "pin": {
      const op = pin(root.opId, later.value, stamp(later.when.by, later.when.at, [root]));
      return { ...withCounted(chain, op), pins: [...chain.pins, op] };
    }
    case "revise": {
      const op = revise(root.opId, { text: "expire revise" }, { ...stamp(later.when.by, later.when.at, [root]), source: later.source });
      return { ...withCounted(chain, op), sources: [...chain.sources, later.source] };
    }
    case "join": {
      const j = remember({ text: "expire joined" }, { ...stamp(later.j.by, later.j.at), source: later.source });
      const first = supersede(root.opId, j.opId, stamp(later.link.by, later.link.at, [root, j]));
      const second = supersede(root.opId, j.opId, stamp(later.again.by, later.again.at, [root, j]));
      const applied = lowest([first, second]);
      return {
        ...chain,
        ops: [...chain.ops, j, first, second],
        counted: [...chain.counted, j, applied],
        ignored: [...chain.ignored, highest([first, second])],
        sources: [...chain.sources, later.source],
      };
    }
    case "trim":
      return withOp(chain, trim(root.opId, stamp(later.when.by, later.when.at, [root])));
    case "expire":
      return { ...chain, secondExpires: [...chain.secondExpires, { when: later.when, delta: later.delta }] };
  }
}

/** Epoch ms of the cutoff, relative to walls the scenario drew itself. */
function pickCutoff(draw: CutoffDraw, chain: Chain): number {
  const latest = MAX_WALL(chain.counted);
  switch (draw.mode) {
    case "latest-counted":
      return latest + draw.delta;
    case "any-op":
      return wallOf(chain.ops[draw.pick % chain.ops.length]!) + draw.delta;
    case "far-before":
      return START_WALL_MS - 180 * DAY_MS + draw.delta;
    case "far-after":
      return latest + 180 * DAY_MS + draw.delta;
  }
}

export const expireRule = defineScenario(
  { title: "`Expire` (prune) and any later op on the same chain", code: 11 },
  expireRuleDraw,
  (d, stamp) => {
    const root = remember({ text: "expire root" }, { ...stamp(d.root.by, d.root.at), source: d.source });
    const first = d.firstPin === undefined ? undefined : pin(root.opId, d.firstPin.value, stamp(d.firstPin.when.by, d.firstPin.when.at, [root]));
    const start: Chain = {
      ops: first === undefined ? [root] : [root, first],
      counted: first === undefined ? [root] : [root, first],
      ignored: [],
      sources: [d.source],
      pins: first === undefined ? [] : [first],
      touches: [],
      secondExpires: [],
    };
    const chain = d.later.reduce((acc, later) => addLater(acc, root, later, stamp), start);
    const cutoff = pickCutoff(d.cutoff, chain);
    const expires = [
      expire(root.opId, cutoff, stamp(d.expire.by, d.expire.at, [root])),
      ...chain.secondExpires.map((e) => expire(root.opId, cutoff + e.delta, stamp(e.when.by, e.when.at, [root]))),
    ];
    return {
      ops: [...chain.ops, ...expires],
      reservedIds: ids(chain.ops.filter(isMemoryOp)),
      expect: (view) => expectExpireRule(view, root, chain, expires),
    };
  },
);

const ids = (ops: readonly Op[]): string[] => ops.map((op) => op.opId);

/** Expired iff some Expire's cutoff is above the wall of every counted op, and the chain is neither
 *  pinned (last Pin by key) nor manual (any version's source). Trim, Expire and ignored ops never
 *  count; "at or after the cutoff" is wall >= cutoff, so a wall equal to the cutoff revives. */
function expectExpireRule(view: ReplicaView, root: Op, chain: Chain, expires: readonly Op<ExpireStructure>[]): void {
  const component = findComponent(view, root.opId);
  expect(component.chains).toHaveLength(1);
  const state = chainHolding(component, root.opId);
  const latest = MAX_WALL(chain.counted);
  const qualifying = byKey(expires).filter((e) => e.structure.cutoff > latest);
  const pinned = chain.pins.length > 0 && highest(chain.pins).structure.value;
  const manual = chain.sources.includes("manual");
  const expired = !pinned && !manual && qualifying.length > 0;
  expect(state.pinned).toBe(pinned);
  expect(state.manual).toBe(manual);
  expect(state.expired).toBe(expired);
  expect(state.expireOpId).toBe(expired ? qualifying[0]!.opId : null);
  expect(versionOf(component, state.headId).status).toBe(expired ? "expired" : "live");
  const surfaced = chain.touches.filter((t) => t.structure.kind === "surfaced").map(wallOf);
  expect(state.touches).toStrictEqual({
    used: chain.touches.some((t) => t.structure.kind === "used"),
    lastSurfacedAt: surfaced.length === 0 ? null : Math.max(...surfaced),
  });
  expect(component.ignored).toStrictEqual(byKey(chain.ignored).map((op) => ({ opId: op.opId, reason: "duplicate-link" })));
}

// ---- an offline device's Touch revives a chain another device expired ----------------------

const offlineTouchDraw = fc.record({
  root: fc.record({ by: fc.constantFrom<"D1" | "D2">("D1", "D2"), at: fc.integer({ min: 0, max: 100_000 }) }),
  source: fc.constantFrom<MemorySource>("agent", "extracted"),
  gap: fc.integer({ min: 0, max: 100_000 }),
  expire: whenArb,
  touch: fc.record({ by: authorArb, extra: fc.integer({ min: 0, max: 90_000 }), kind: fc.constantFrom<TouchKind>("used", "surfaced") }),
});

export const expireOfflineTouch = defineScenario({ title: "expireOfflineTouch", code: 13 }, offlineTouchDraw, (d, stamp) => {
  const root = remember({ text: "offline touch root" }, { ...stamp(d.root.by, d.root.at), source: d.source });
  const cutoff = wallOf(root) + 1 + d.gap; // the memory is older than the window, so only the Touch can revive it
  const expireOp = expire(root.opId, cutoff, stamp(d.expire.by, d.expire.at, [root]));
  const touchWall = cutoff + d.touch.extra; // inside the window: at or after the cutoff
  const offset = touchWall - START_WALL_MS - (d.touch.by === "DS" ? stamp.shiftMs : 0);
  const touchOp = touch(root.opId, d.touch.kind, stamp(d.touch.by, offset, [root]));
  return {
    ops: [root, expireOp, touchOp],
    reservedIds: [root.opId],
    expect: (view) => {
      const component = findComponent(view, root.opId);
      const state = chainHolding(component, root.opId);
      expect(wallOf(touchOp)).toBe(touchWall);
      expect(state.expired).toBe(false);
      expect(state.expireOpId).toBeNull();
      expect(versionOf(component, state.headId).status).toBe("live");
    },
  };
});
