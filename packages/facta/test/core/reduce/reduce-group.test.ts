import * as fc from "fast-check";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_HISTORY_RETENTION } from "../../../src/core/op/types.ts";
import { historyRetention, reduceGroup } from "../../../src/core/reduce/reduce-group.ts";
import { deviceAdd, groupSetting, keyEpoch, resetOpBuilders, testDeviceId } from "../../support/ops.ts";

beforeEach(resetOpBuilders);

const G = testDeviceId("recovery-genesis");
const d1 = testDeviceId("dev-1");
const d2 = testDeviceId("dev-2");
const stranger = testDeviceId("stranger");

const add1 = () => deviceAdd(d1, { at: 1000, device: d1, signer: G, name: "laptop" });

describe("reduceGroup", () => {
  it("has no history setting by default, and the retention default is keep", () => {
    const group = reduceGroup([add1()], G);
    expect(group.history).toBeNull();
    expect(historyRetention(group)).toBe(DEFAULT_HISTORY_RETENTION);
    expect(historyRetention(group)).toBe("keep");
  });

  it("takes the highest-key GroupSetting{history}", () => {
    const early = groupSetting("trim", { at: 2000, device: d1 });
    const late = groupSetting("keep", { at: 3000, device: d1 });
    const group = reduceGroup([add1(), late, early], G);
    expect(group.history).toEqual({ value: "keep", opId: late.opId });
    expect(historyRetention(reduceGroup([add1(), early], G))).toBe("trim");
  });

  it("breaks an hlc tie by device id, then op id", () => {
    const x = groupSetting("trim", { at: 2000, device: d1 });
    const y = groupSetting("keep", { at: 2000, device: d2 });
    expect(reduceGroup([x, y], G).history?.opId).toBe(y.opId);
  });

  it("lists accepted KeyEpochs in key order and leaves out ignored ones", () => {
    const e1 = keyEpoch([d1], { at: 3000, device: d1 });
    const e2 = keyEpoch([d1], { at: 2000, device: d1 });
    const bad = keyEpoch([d1], { at: 2500, device: stranger });
    const group = reduceGroup([add1(), e1, bad, e2], G);
    expect(group.epochs.map((e) => e.opId)).toEqual([e2.opId, e1.opId]);
    expect(group.epochs[0]?.epochId).toBe(e2.structure.epochId);
  });

  it("records device names from accepted DeviceAdds, last writer wins", () => {
    const renamed = deviceAdd(d1, { at: 2000, device: d1, name: "desktop" });
    const bad = deviceAdd(d2, { at: 2500, device: stranger, name: "ghost" });
    const group = reduceGroup([add1(), renamed, bad], G);
    expect(group.deviceNames).toEqual({ [d1]: "desktop" });
  });

  it("carries the trust state", () => {
    const group = reduceGroup([add1()], G);
    expect(group.trust.trusted).toEqual([d1]);
    expect(group.trust.recoveryKey).toBe(G);
  });

  it("gives equal results for every permutation of the input", async () => {
    const ops = [
      add1(),
      deviceAdd(d2, { at: 1500, device: d1, name: "phone" }),
      groupSetting("trim", { at: 2000, device: d1 }),
      groupSetting("keep", { at: 2000, device: d2 }),
      keyEpoch([d1, d2], { at: 2500, device: d2 }),
      keyEpoch([d1], { at: 2600, device: stranger }),
    ];
    const expected = reduceGroup(ops, G);
    await fc.assert(
      fc.property(fc.shuffledSubarray(ops, { minLength: ops.length }), (perm) => {
        expect(reduceGroup(perm, G)).toEqual(expected);
      }),
    );
  });
});
