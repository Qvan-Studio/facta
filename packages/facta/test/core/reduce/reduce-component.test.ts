import { beforeEach, describe, expect, it } from "vitest";
import { compareOrderKey, sortByOrderKey } from "../../../src/core/op/order.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { ReduceInputError, reduceComponent } from "../../../src/core/reduce/index.ts";
import {
  forget,
  groupSetting,
  pin,
  remember,
  resetOpBuilders,
  revise,
  supersede,
  touch,
  trim,
} from "../../support/ops.ts";
import { devA, devB, onlyChain, reduceAll, versionOf } from "../../support/reduce.ts";

beforeEach(resetOpBuilders);

describe("reduceComponent input checks", () => {
  it("throws ReduceInputError for ops that are not sorted by order key", () => {
    const a = remember({}, { at: 1000 });
    const b = remember({}, { at: 2000 });
    expect(() => reduceComponent([b, a])).toThrow(ReduceInputError);
  });

  it("throws ReduceInputError for a duplicate opId, whether adjacent or not", () => {
    const a = remember({}, { at: 1000 });
    const again = { ...a, hlc: remember({}, { at: 3000 }).hlc };
    expect(() => reduceComponent([a, a])).toThrow(ReduceInputError);
    expect(() => reduceComponent([a, remember({}, { at: 2000 }), again])).toThrow(ReduceInputError);
  });

  it("throws ReduceInputError for a group op", () => {
    const a = remember({}, { at: 1000 });
    expect(() => reduceComponent([a, groupSetting("trim", { at: 2000 })])).toThrow(ReduceInputError);
  });

  it("throws ReduceInputError when there is no Remember or Revise", () => {
    expect(() => reduceComponent([])).toThrow(ReduceInputError);
    expect(() => reduceComponent([pin("x", true)])).toThrow(ReduceInputError);
  });

  it("stays total when every Revise is unknown-target: no versions, componentId is the lowest Revise", () => {
    const orphan = revise("missing", {}, { at: 1000 });
    const orphan2 = revise(orphan.opId, {}, { at: 2000 });
    const state = reduceAll(orphan2, orphan);
    expect(state.componentId).toBe(orphan.opId);
    expect(state.versions).toEqual([]);
    expect(state.chains).toEqual([]);
    expect(state.ignored).toEqual([
      { opId: orphan.opId, reason: "unknown-target" },
      { opId: orphan2.opId, reason: "unknown-target" },
    ]);
  });
});

describe("reduceComponent output", () => {
  it("ignores a Pin naming an id that is not a created version", () => {
    const r = remember({}, { at: 1000 });
    const stray = pin("no-such-memory", true, { at: 2000 });
    const state = reduceAll(r, stray);
    expect(state.ignored).toEqual([{ opId: stray.opId, reason: "unknown-target" }]);
    expect(onlyChain(state).pinned).toBe(false);
  });

  it("reports touches, manual flag and the head's createdAt per chain", () => {
    const r = remember({}, { at: 1000, source: "manual", createdAt: 10 });
    const v2 = revise(r.opId, {}, { at: 2000, createdAt: 20 });
    const state = reduceAll(
      r,
      v2,
      touch(r.opId, "surfaced", { at: 3000 }),
      touch(v2.opId, "surfaced", { at: 4000 }),
      touch(r.opId, "used", { at: 3500 }),
    );
    expect(onlyChain(state)).toMatchObject({
      manual: true,
      createdAt: 20,
      touches: { used: true, lastSurfacedAt: 4000 },
    });
    const bare = onlyChain(reduceAll(remember({}, { at: 1000 })));
    expect(bare.touches).toEqual({ used: false, lastSurfacedAt: null });
  });

  it("sets trimmedBy to the lowest-key Trim and drops that version's content", () => {
    const r = remember({}, { at: 1000 });
    const v2 = revise(r.opId, {}, { at: 2000 });
    const t1 = trim(r.opId, { at: 3000 });
    const t2 = trim(r.opId, { at: 4000 });
    const state = reduceAll(r, v2, t2, t1);
    expect(versionOf(state, r.opId)).toMatchObject({ trimmedBy: t1.opId, content: null });
    expect(versionOf(state, v2.opId).content).not.toBeNull();
    expect(state.contentToDrop).toEqual([r.opId]);
  });

  it("orders every array canonically", () => {
    // Two chains inside one component: a Forget dropped the link that joined them.
    const gone = remember({}, { at: 1000 });
    const kept = remember({}, { at: 1100 });
    const keptV2 = revise(kept.opId, {}, { at: 1200, device: devA });
    const keptFork = revise(kept.opId, {}, { at: 1200, device: devB });
    const link = supersede(gone.opId, kept.opId, { at: 2000 });
    const f = forget(gone.opId, [gone.opId], { at: 3000 });
    const late = revise(gone.opId, {}, { at: 4000 });
    const state = reduceAll(late, f, link, keptFork, keptV2, kept, gone);
    const keys = <T extends { hlc: string; deviceId: string; opId: string }>(xs: readonly T[]) =>
      xs.every((x, i) => i === 0 || compareOrderKey(xs[i - 1]!, x) < 0);
    expect(keys(state.versions.map((v) => ({ hlc: v.hlc, deviceId: v.deviceId, opId: v.id })))).toBe(true);
    expect(state.opIds).toEqual(sortByOrderKey([gone, kept, keptV2, keptFork, link, f, late]).map((o) => o.opId));
    expect(state.contentToDrop).toEqual([gone.opId, late.opId]);
    expect(state.componentId).toBe(gone.opId);
    expect(state.forgottenConcurrent).toEqual([{ forgetOpId: f.opId, versionId: late.opId }]);
    expect(state.droppedLinks.map((l) => l.opId)).toEqual([link.opId]);
  });

  it("orders chains by their head's key after a Forget split a component", () => {
    // gone -> (Supersede) -> a; a separate chain b with a higher key than a's head.
    const a = remember({}, { at: 1100 });
    const b = remember({}, { at: 1500 });
    const joined = remember({}, { at: 1200 });
    const link = supersede(a.opId, joined.opId, { at: 2000 });
    const link2 = supersede(joined.opId, b.opId, { at: 2100 });
    const f = forget(joined.opId, [joined.opId], { at: 3000 });
    const state = reduceAll(a, b, joined, link, link2, f);
    expect(state.chains.map((c) => c.headId)).toEqual([a.opId, b.opId]);
  });

  it("gives the same state for the same set built in two different insertion orders", () => {
    const make = (order: "forward" | "reverse"): Op[] => {
      const ids = { r: "id-r", v2: "id-v2", s: "id-s", p: "id-p" };
      const build = {
        r: () => remember({}, { at: 1000, opId: ids.r }),
        v2: () => revise(ids.r, {}, { at: 2000, opId: ids.v2 }),
        s: () => remember({}, { at: 2500, opId: ids.s }),
        p: () => pin(ids.r, true, { at: 3000, opId: ids.p }),
      };
      const names = ["r", "v2", "s", "p"] as const;
      const ordered = order === "forward" ? names : [...names].reverse();
      const link = supersede(ids.v2, ids.s, { at: 4000, opId: "id-link" });
      return [...ordered.map((n) => build[n]()), link];
    };
    expect(reduceAll(...make("forward"))).toStrictEqual(reduceAll(...make("reverse")));
  });

  it("does not mutate its input", () => {
    const r = remember({}, { at: 1000 });
    const v2 = revise(r.opId, {}, { at: 2000 });
    const f = forget(r.opId, [r.opId], { at: 3000 });
    const ops = [r, v2, f];
    const expected = reduceComponent(ops);
    const freeze = (op: Op): void => {
      Object.freeze(op.structure);
      Object.freeze(op.content);
      Object.freeze(op);
    };
    ops.forEach(freeze);
    Object.freeze(ops);
    expect(reduceComponent(ops)).toStrictEqual(expected);
  });
});

describe("reduceComponent on a long-lived chain", () => {
  // Touches accumulate for as long as a memory exists. Spreading every op into Math.max throws
  // RangeError past the engine's argument limit; the reducer must stay total.
  it("reduces a chain with 300,000 touches without throwing", () => {
    const r = remember({}, { at: 1000 });
    const touches = Array.from({ length: 300_000 }, (_, i) => touch(r.opId, i % 2 === 0 ? "surfaced" : "used", { at: 2000 + i }));
    const state = reduceComponent([r, ...touches]);
    expect(onlyChain(state).touches.lastSurfacedAt).toBe(2000 + 299_998);
  }, 30_000);
});
