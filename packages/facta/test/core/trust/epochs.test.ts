import { describe, expect, it } from "vitest";
import { currentEpoch, keyEpochViews } from "../../../src/core/trust/epochs.ts";
import { buildTrustedDevices } from "../../../src/core/trust.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { DEVICE_A, DEVICE_B, RECOVERY, epochOp, addOp, removeOp } from "./ops.ts";

const E1 = "0194f7c2-0000-7000-8000-0000000000e1";
const E2 = "0194f7c2-0000-7000-8000-0000000000e2";
const E3 = "0194f7c2-0000-7000-8000-0000000000e3";

const all = (): boolean => true;
const choose = (ops: readonly Op[], canOpen: (id: string) => boolean = all): string | null =>
  currentEpoch(keyEpochViews(ops, buildTrustedDevices(ops, RECOVERY)), canOpen);

const base = [addOp(1, DEVICE_A, RECOVERY), epochOp(2, DEVICE_A, E1)];

describe("currentEpoch", () => {
  it("is null without a KeyEpoch", () => {
    expect(choose([base[0] as Op])).toBeNull();
  });

  it("takes the introduction with the highest order key, in any input order", () => {
    const ops = [...base, epochOp(5, DEVICE_A, E2)];
    expect(choose(ops)).toBe(E2);
    expect(choose([...ops].reverse())).toBe(E2);
  });

  it("breaks a tie of two concurrent epochs by the order key", () => {
    const ops = [...base, addOp(3, DEVICE_B, DEVICE_A), epochOp(6, DEVICE_A, E2), epochOp(6, DEVICE_B, E3)];
    expect(choose(ops)).toBe(DEVICE_A < DEVICE_B ? E3 : E2);
  });

  it("is not moved by a re-wrap of an earlier epoch", () => {
    const ops = [...base, epochOp(5, DEVICE_A, E2), epochOp(9, DEVICE_A, E1)];
    expect(choose(ops)).toBe(E2);
  });

  it("skips an epoch this device cannot open", () => {
    const ops = [...base, epochOp(5, DEVICE_A, E2)];
    expect(choose(ops, (id) => id === E1)).toBe(E1);
    expect(choose(ops, () => false)).toBeNull();
  });

  it("ignores a KeyEpoch from a signer that is not trusted", () => {
    const stranger = epochOp(7, DEVICE_B, E2);
    expect(choose([...base, stranger])).toBe(E1);
  });

  it("ignores a KeyEpoch from a removed device", () => {
    const ops = [...base, addOp(3, DEVICE_B, DEVICE_A), removeOp(4, DEVICE_B, DEVICE_A), epochOp(7, DEVICE_B, E2)];
    expect(choose(ops)).toBe(E1);
  });

  it("does not let an unauthorized earlier op claim to introduce an epoch", () => {
    const ops = [...base, epochOp(1, DEVICE_B, E3), epochOp(5, DEVICE_A, E2), epochOp(8, DEVICE_A, E3)];
    expect(choose(ops)).toBe(E3);
  });
});
