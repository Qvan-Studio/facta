import { beforeEach, describe, expect, it } from "vitest";
import { DAY_MS } from "../../src/core/keeper.ts";
import { sortByOrderKey } from "../../src/core/op/order.ts";
import type { Op } from "../../src/core/op/types.ts";
import { reduceComponent } from "../../src/core/reduce/index.ts";
import {
  EXPIRE_CONTENT_GRACE_MS,
  expiredContentOpIds,
  expiredSince,
  GONE_UNEXPLAINED_WARN_MS,
} from "../../src/core/retention.ts";
import { expire, forget, pin, remember, resetOpBuilders, revise, supersede, touch } from "../support/ops.ts";

const T0 = Date.UTC(2026, 0, 1);
const day = (n: number): number => T0 + n * DAY_MS;

const reduced = (...ops: Op[]) => {
  const sorted = sortByOrderKey(ops);
  return { ops: sorted, state: reduceComponent(sorted) };
};
const dropAt = (nowDay: number, ...ops: Op[]) => {
  const { ops: sorted, state } = reduced(...ops);
  return expiredContentOpIds(sorted, state, day(nowDay));
};
const since = (...ops: Op[]) => {
  const { ops: sorted, state } = reduced(...ops);
  return expiredSince(sorted, state.chains[0]!);
};

describe("retention rules", () => {
  beforeEach(resetOpBuilders);

  it("keeps content for 90 days and warns about unexplained gone content after 7", () => {
    expect([EXPIRE_CONTENT_GRACE_MS, GONE_UNEXPLAINED_WARN_MS]).toEqual([90 * DAY_MS, 7 * DAY_MS]);
  });

  it("dates expiry from the standing Expire: none after a revival, the later one after a re-expiry", () => {
    const first = remember({}, { at: day(0) });
    const old = expire(first.opId, day(20), { at: day(200) });
    expect(since(first)).toBeNull();
    expect(since(first, old)).toBe(day(200));
    const revival = touch(first.opId, "used", { at: day(210) });
    expect(since(first, old, revival)).toBeNull();
    const again = expire(first.opId, day(220), { at: day(400) });
    expect(since(first, old, revival, again)).toBe(day(400));
  });

  it("never names content of a chain with a used Touch, even one too old to revive it", () => {
    const first = remember({}, { at: day(0) });
    const used = touch(first.opId, "used", { at: day(10) });
    const gone = expire(first.opId, day(21), { at: day(201) });
    expect(since(first, used, gone)).toBe(day(201)); // still expired: the cutoff is past the Touch
    expect(dropAt(400, first, used, gone)).toEqual([]);
    const surfaced = touch(first.opId, "surfaced", { at: day(10) });
    expect(dropAt(400, first, surfaced, gone)).toEqual([first.opId]);
  });

  it("names every version of a chain once its Expire has stood 90 days, not at 89", () => {
    const first = remember({}, { at: day(0) });
    const second = revise(first.opId, { text: "Use pnpm 9" }, { at: day(1) });
    const gone = expire(second.opId, day(20), { at: day(200) });
    expect(dropAt(289, first, second, gone)).toEqual([]);
    expect(dropAt(290, first, second, gone)).toEqual([first.opId, second.opId]);
    expect(dropAt(291, first, second, gone)).toEqual([first.opId, second.opId]);
  });

  it("never names a pinned or manual chain, or a version a Forget already removed", () => {
    const pinned = remember({}, { at: day(0) });
    expect(dropAt(999, pinned, pin(pinned.opId, true, { at: day(1) }), expire(pinned.opId, day(20), { at: day(200) }))).toEqual([]);
    const manual = remember({}, { at: day(0), source: "manual" });
    expect(dropAt(999, manual, expire(manual.opId, day(20), { at: day(200) }))).toEqual([]);
    const forgotten = remember({}, { at: day(0) });
    expect(dropAt(999, forgotten, forget(forgotten.opId, [forgotten.opId], { at: day(1) }))).toEqual([]);
  });

  it("leaves the live chain of a component alone when only the other chain expired", () => {
    const x = remember({ text: "x" }, { at: day(0) });
    const y = remember({ text: "y" }, { at: day(1) });
    const z = remember({ text: "z" }, { at: day(2) });
    // y -> z is linked, then x joins z; forgetting y's chain head z drops links and splits the component.
    const ops = [x, y, z, supersede(x.opId, z.opId, { at: day(3) }), supersede(y.opId, z.opId, { at: day(4) })];
    const split = [...ops, forget(z.opId, [z.opId], { at: day(5) }), expire(x.opId, day(20), { at: day(200) })];
    const { state } = reduced(...split);
    expect(state.chains.length).toBeGreaterThan(1);
    expect(dropAt(999, ...split)).toEqual([x.opId]);
  });
});
