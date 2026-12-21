import * as fc from "fast-check";
import { expect } from "vitest";
import type { HistoryRetention } from "../../../../src/core/op/types.ts";
import { historyRetention } from "../../../../src/core/reduce/reduce-group.ts";
import { deviceAdd, groupSetting, remember } from "../../ops.ts";
import {
  DEVICE_L2,
  authorArb,
  defineScenario,
  findComponent,
  highest,
  offsetArb,
  sourceArb,
} from "./types.ts";

const whenArb = fc.record({ by: authorArb, at: offsetArb });
const L2_NAME = "second late laptop";

// ---- GroupSetting: last writer wins --------------------------------------------------------

const settingsDraw = fc.array(
  fc.record({ when: whenArb, value: fc.constantFrom<HistoryRetention>("trim", "keep") }),
  { minLength: 0, maxLength: 3 },
);

/** The fixtures and the noise also write settings, so the winner is the highest key among every
 *  GroupSetting any replica applied (`applied`), not only this scenario's. */
export const groupSettingLww = defineScenario({ title: "groupSettingLww", code: 14 }, settingsDraw, (settings, stamp) => {
  const ops = settings.map((s) => groupSetting(s.value, stamp(s.when.by, s.when.at)));
  return {
    ops,
    reservedIds: [],
    expect: (view, applied) => {
      const writes = applied.flatMap((op) => (op.structure.type === "group-setting/v1" ? [{ op, value: op.structure.value }] : []));
      if (writes.length === 0) {
        expect(view.group.history).toBeNull();
        expect(historyRetention(view.group)).toBe("keep");
        return;
      }
      const winner = highest(writes.map((w) => w.op));
      const value = writes.find((w) => w.op === winner)!.value;
      expect(view.group.history).toStrictEqual({ value, opId: winner.opId });
      expect(historyRetention(view.group)).toBe(value);
    },
  };
});

// ---- a device added later ------------------------------------------------------------------

const lateDraw = fc.record({
  add: fc.record({ by: fc.constantFrom<"D1" | "DS">("D1", "DS"), at: offsetArb }),
  memories: fc.array(fc.record({ at: offsetArb, source: sourceArb }), { minLength: 1, maxLength: 3 }),
});

/** DeviceAdd{L2} signed by D1 (or DS), and Remembers authored by L2 whose keys fall before or after
 *  the add: arrival order and key order do not matter, every L2 op ends up applied. */
export const lateDevice = defineScenario({ title: "lateDevice", code: 15 }, lateDraw, (d, stamp) => {
  const add = deviceAdd(DEVICE_L2, { ...stamp(d.add.by, d.add.at), name: L2_NAME });
  const memories = d.memories.map((m, i) =>
    remember({ text: `late device note ${i}` }, { ...stamp("L2", m.at), source: m.source }),
  );
  return {
    ops: [add, ...memories],
    reservedIds: memories.map((m) => m.opId),
    expect: (view) => {
      expect(view.pending.filter((p) => [add, ...memories].some((op) => op.opId === p.opId))).toStrictEqual([]);
      for (const memory of memories) findComponent(view, memory.opId); // applied: its version exists
      expect(view.group.trust.trusted).toContain(DEVICE_L2);
      expect(view.group.deviceNames[DEVICE_L2]).toBe(L2_NAME);
    },
  };
});
