import { describe, expect, it } from "vitest";
import { admitted } from "../../src/app/admission.ts";
import { addOp, DEVICE_A, DEVICE_B, RECOVERY, removeOp } from "../core/trust/ops.ts";

/* Whether the log shows that this device was added (docs/design.md, "Pairing", step 9). */

const first = addOp(1, DEVICE_A, RECOVERY);
const add = addOp(2, DEVICE_B, DEVICE_A);
const named = { deviceAddOpId: add.opId, deviceId: DEVICE_B };

describe("admitted", () => {
  it("is true for an accepted add of this device", () => {
    expect(admitted([first, add], RECOVERY, named)).toBe(true);
  });

  it("stays true when the signer is removed afterwards", () => {
    expect(admitted([first, add, removeOp(3, DEVICE_A, DEVICE_B)], RECOVERY, named)).toBe(true);
  });

  it("is false once this device is removed", () => {
    expect(admitted([first, add, removeOp(3, DEVICE_B, DEVICE_A)], RECOVERY, named)).toBe(false);
  });

  it("is false for an add the replay ignored, even when a later one trusts the device", () => {
    const early = addOp(0, DEVICE_B, DEVICE_A);
    const ops = [early, first, add];
    expect(admitted(ops, RECOVERY, { deviceAddOpId: early.opId, deviceId: DEVICE_B })).toBe(false);
  });
});
