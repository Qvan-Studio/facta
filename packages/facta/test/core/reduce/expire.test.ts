import * as fc from "fast-check";
import { beforeEach, describe, expect, it } from "vitest";
import { sortByOrderKey } from "../../../src/core/op/order.ts";
import { decodeHlc } from "../../../src/core/hlc.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { reduceComponent } from "../../../src/core/reduce/index.ts";
import { expire, forget, pin, remember, resetOpBuilders, revise, supersede, touch, trim } from "../../support/ops.ts";
import { devA, devB, onlyChain, reduceAll, versionOf } from "../../support/reduce.ts";

beforeEach(resetOpBuilders);

const CUTOFF = 5000;
const base = () => remember({}, { at: 1000 });

describe("Expire", () => {
  it("expires the head when no other op is at or after the cutoff", () => {
    const r = base();
    const e = expire(r.opId, CUTOFF, { at: 6000 });
    const state = reduceAll(r, e);
    expect(onlyChain(state)).toMatchObject({ expired: true, expireOpId: e.opId });
    expect(versionOf(state, r.opId).status).toBe("expired");
  });

  it("does not expire a pinned chain", () => {
    const r = base();
    const state = reduceAll(r, pin(r.opId, true, { at: 2000 }), expire(r.opId, CUTOFF, { at: 6000 }));
    expect(onlyChain(state)).toMatchObject({ expired: false, expireOpId: null });
    expect(versionOf(state, r.opId).status).toBe("live");
  });

  it("expires a chain whose pin was later removed", () => {
    const r = base();
    const state = reduceAll(
      r,
      pin(r.opId, true, { at: 2000 }),
      pin(r.opId, false, { at: 3000 }),
      expire(r.opId, CUTOFF, { at: 6000 }),
    );
    expect(onlyChain(state).expired).toBe(true);
  });

  it("does not expire a chain with a manual version, even a non-head one", () => {
    const manual = remember({}, { at: 1000, source: "manual" });
    const next = revise(manual.opId, {}, { at: 2000, source: "agent" });
    const state = reduceAll(manual, next, expire(next.opId, CUTOFF, { at: 6000 }));
    expect(onlyChain(state)).toMatchObject({ manual: true, expired: false });
  });

  it.each([
    ["Touch used", (id: string) => touch(id, "used", { at: CUTOFF })],
    ["Touch surfaced", (id: string) => touch(id, "surfaced", { at: CUTOFF })],
    ["Pin true", (id: string) => pin(id, true, { at: CUTOFF })],
    ["Pin false", (id: string) => pin(id, false, { at: CUTOFF })],
    ["Touch used after the cutoff", (id: string) => touch(id, "used", { at: 5800 })],
  ])("is revived by a %s at or after the cutoff", (_name, build) => {
    const r = base();
    const state = reduceAll(r, expire(r.opId, CUTOFF, { at: 6000 }), build(r.opId));
    expect(onlyChain(state)).toMatchObject({ expired: false, expireOpId: null });
    expect(versionOf(state, r.opId).status).toBe("live");
  });

  it("is revived by a Revise at the cutoff", () => {
    const r = base();
    const rev = revise(r.opId, {}, { at: CUTOFF });
    const state = reduceAll(r, rev, expire(r.opId, CUTOFF, { at: 6000 }));
    expect(onlyChain(state)).toMatchObject({ expired: false, headId: rev.opId });
  });

  it("is revived by a Supersede at the cutoff", () => {
    const r = base();
    const other = remember({}, { at: 2000 });
    const link = supersede(r.opId, other.opId, { at: CUTOFF });
    const state = reduceAll(r, other, link, expire(r.opId, CUTOFF, { at: 6000 }));
    expect(onlyChain(state).expired).toBe(false);
  });

  it("is not revived by an op older than the cutoff", () => {
    const r = base();
    const state = reduceAll(r, touch(r.opId, "used", { at: CUTOFF - 1 }), expire(r.opId, CUTOFF, { at: 6000 }));
    expect(onlyChain(state).expired).toBe(true);
  });

  it("is not revived by a later Expire or Trim, nor by the Expire's own time", () => {
    const r = base();
    const first = expire(r.opId, CUTOFF, { at: 6000 });
    const second = expire(r.opId, CUTOFF, { at: 9000 });
    const state = reduceAll(r, first, second, trim(r.opId, { at: 9500 }));
    expect(onlyChain(state)).toMatchObject({ expired: true, expireOpId: first.opId });
  });

  it("uses the lowest-key Expire that still qualifies", () => {
    const r = base();
    const early = expire(r.opId, CUTOFF, { at: 6000 });
    const late = expire(r.opId, 9000, { at: 10000 });
    const state = reduceAll(r, touch(r.opId, "used", { at: 5500 }), early, late);
    expect(onlyChain(state)).toMatchObject({ expired: true, expireOpId: late.opId });
  });

  it.each([
    ["lower than", 5500],
    ["higher than", 7000],
  ])("is revived by an offline device's Touch whose order key is %s the Expire's", (_name, touchAt) => {
    const r = remember({}, { at: 1000, device: devB });
    const e = expire(r.opId, CUTOFF, { at: 6000, device: devB });
    const offline = touch(r.opId, "used", { at: touchAt, device: devA });
    const state = reduceAll(r, e, offline);
    expect(onlyChain(state).expired).toBe(false);
  });
});

describe("Expire revival is independent of arrival order", () => {
  const r = remember({}, { at: 1000 });
  const surfaced = touch(r.opId, "surfaced", { at: 2000 });
  const pinOff = pin(r.opId, false, { at: 3000 });
  const used = touch(r.opId, "used", { at: 5500 });
  const e1 = expire(r.opId, 5000, { at: 6000 });
  const e2 = expire(r.opId, 2500, { at: 6100 });
  const all: readonly Op[] = [r, surfaced, pinOff, used, e1, e2];

  it("gives one state for every permutation of the 6-op set", async () => {
    const reference = reduceComponent(sortByOrderKey(all));
    expect(onlyChain(reference).expired).toBe(false);
    await fc.assert(
      fc.property(fc.shuffledSubarray(all, { minLength: all.length, maxLength: all.length }), (perm) => {
        expect(reduceComponent(sortByOrderKey(perm))).toStrictEqual(reference);
      }),
    );
  });

  it("matches an independent oracle for every subset that keeps the Remember", async () => {
    const wall = (op: Op) => decodeHlc(op.hlc).wallMs;
    const others = all.filter((op) => op !== r);
    await fc.assert(
      fc.property(fc.shuffledSubarray(others), (subset) => {
        const present = [r, ...subset];
        const qualifies = (e: typeof e1) =>
          subset.includes(e) && !present.some((op) => op !== e1 && op !== e2 && wall(op) >= e.structure.cutoff);
        const expected = [e1, e2].find(qualifies); // e1 has the lower key
        const chain = onlyChain(reduceComponent(sortByOrderKey(present)));
        expect(chain.expired).toBe(expected !== undefined);
        expect(chain.expireOpId).toBe(expected?.opId ?? null);
      }),
    );
  });
});

describe("Expire after a Forget split a component into two chains", () => {
  // docs/design.md, "Components": pin, manual, Touch and Expire are evaluated per chain. Once a
  // Forget drops the link that joined two memories, each is its own memory again; a Pin or Touch
  // on one no longer keeps the other.
  it("evaluates pin and revival per chain, not across the component", () => {
    const a = remember({}, { at: 1000 });
    const joined = remember({}, { at: 1200 });
    const b = remember({}, { at: 1500 });
    const s1 = supersede(a.opId, joined.opId, { at: 2000 });
    const s2 = supersede(joined.opId, b.opId, { at: 2100 });
    const f = forget(joined.opId, [joined.opId], { at: 3000 });
    const p = pin(a.opId, true, { at: 4000 });
    const t = touch(a.opId, "used", { at: 5500 });
    const e = expire(b.opId, CUTOFF, { at: 6000 });

    const state = reduceAll(a, joined, b, s1, s2, f, p, t, e);

    const chainOf = (id: string) => state.chains.find((c) => c.headId === id);
    expect(state.chains).toHaveLength(2);
    expect(chainOf(a.opId)).toMatchObject({ pinned: true, expired: false });
    expect(chainOf(b.opId)).toMatchObject({ pinned: false, expired: true, expireOpId: e.opId });
  });
});
