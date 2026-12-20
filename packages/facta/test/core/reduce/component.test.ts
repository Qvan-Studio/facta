import { beforeEach, describe, expect, it } from "vitest";
import { sortByOrderKey } from "../../../src/core/op/order.ts";
import type { Op } from "../../../src/core/op/types.ts";
import {
  componentOf,
  isComponentOp,
  opDependencies,
  opRefs,
  partitionComponents,
} from "../../../src/core/reduce/index.ts";
import {
  deviceAdd,
  deviceRemove,
  expire,
  forget,
  groupSetting,
  keyEpoch,
  pin,
  recoveryRotate,
  remember,
  resetOpBuilders,
  revise,
  supersede,
  testDeviceId,
  touch,
  trim,
} from "../../support/ops.ts";

beforeEach(resetOpBuilders);

const ids = (ops: readonly Op[]) => ops.map((op) => op.opId);

describe("opRefs and opDependencies", () => {
  it("follows the table for all 13 op types", () => {
    const a = remember();
    const b = remember();
    const c = remember();
    const rv = revise(a.opId);
    const rows: [string, Op, string[], string[]][] = [
      ["remember", a, [a.opId], []],
      ["revise", rv, [rv.opId, a.opId], [a.opId]],
      ["supersede", supersede(a.opId, b.opId), [a.opId, b.opId], [a.opId, b.opId]],
      ["forget", forget(a.opId, [b.opId, c.opId]), [a.opId, b.opId, c.opId], [a.opId, b.opId, c.opId]],
      ["pin", pin(a.opId, true), [a.opId], [a.opId]],
      ["touch", touch(a.opId, "used"), [a.opId], [a.opId]],
      ["expire", expire(a.opId, 5), [a.opId], [a.opId]],
      ["trim", trim(a.opId), [a.opId], [a.opId]],
      ["group-setting", groupSetting("trim"), [], []],
      ["device-add", deviceAdd(testDeviceId("new")), [], []],
      ["device-remove", deviceRemove(testDeviceId("new")), [], []],
      ["key-epoch", keyEpoch([testDeviceId("new")]), [], []],
      ["recovery-rotate", recoveryRotate(testDeviceId("new")), [], []],
    ];
    for (const [name, op, refs, deps] of rows) {
      expect(opRefs(op), `${name} refs`).toEqual(refs);
      expect(opDependencies(op), `${name} dependencies`).toEqual(deps);
    }
  });

  it("marks group ops as belonging to no component", () => {
    expect(isComponentOp(groupSetting("keep"))).toBe(false);
    expect(isComponentOp(remember())).toBe(true);
    expect(isComponentOp(trim("x"))).toBe(true);
  });
});

describe("componentOf", () => {
  it("keeps two unrelated chains apart", () => {
    const r1 = remember();
    const v1 = revise(r1.opId);
    const r2 = remember();
    const p2 = pin(r2.opId, true);
    const all = [p2, v1, r2, r1];
    expect(ids(componentOf(v1, all))).toEqual(ids([r1, v1]));
    expect(ids(componentOf(p2, all))).toEqual(ids([r2, p2]));
  });

  it("merges two chains through a Supersede, sorted by order key", () => {
    const r1 = remember();
    const r2 = remember();
    const link = supersede(r1.opId, r2.opId);
    const all = [link, r2, r1];
    expect(ids(componentOf(r1, all))).toEqual(ids([r1, r2, link]));
    expect(ids(componentOf(r2, all))).toEqual(ids([r1, r2, link]));
  });

  it("stays one component after a Forget dropped a link", () => {
    const r1 = remember();
    const r2 = remember();
    const link = supersede(r1.opId, r2.opId);
    const f = forget(r1.opId, [r1.opId]);
    const all = [r1, r2, link, f];
    expect(ids(componentOf(f, all))).toEqual(ids(sortByOrderKey(all)));
    expect(ids(componentOf(r2, all))).toEqual(ids(sortByOrderKey(all)));
  });

  it("includes the seed even when it is not in the set, and nothing for a group op", () => {
    const r1 = remember();
    const p = pin(r1.opId, true);
    expect(ids(componentOf(p, [r1]))).toEqual(ids([r1, p]));
    expect(componentOf(groupSetting("keep"), [r1])).toEqual([]);
  });
});

describe("partitionComponents", () => {
  it("skips group ops and groups the rest, ordered by the component's first memory", () => {
    const r1 = remember();
    const r2 = remember();
    const r3 = remember();
    const link = supersede(r2.opId, r3.opId);
    const setting = groupSetting("trim");
    const v1 = revise(r1.opId);
    const groups = partitionComponents([setting, link, v1, r3, r2, r1]);
    expect(groups.map(ids)).toEqual([ids([r1, v1]), ids([r2, r3, link])]);
  });

  it("returns nothing for an empty or group-only input", () => {
    expect(partitionComponents([])).toEqual([]);
    expect(partitionComponents([groupSetting("keep")])).toEqual([]);
  });
});
