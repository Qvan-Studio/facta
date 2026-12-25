import { describe, expect, it } from "vitest";
import { deviceDirectory } from "../../../src/core/trust/directory.ts";
import { buildTrustedDevices } from "../../../src/core/trust.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { addOp, DEVICE_A, DEVICE_B, RECOVERY, removeOp } from "./ops.ts";

const directory = (ops: readonly Op[]) => deviceDirectory(ops, buildTrustedDevices(ops, RECOVERY));

const first = addOp(1, DEVICE_A, RECOVERY, "laptop");
const second = addOp(2, DEVICE_B, DEVICE_A, "desktop");

describe("deviceDirectory", () => {
  it("lists devices in add order with their key, name and who added them", () => {
    expect(directory([second, first])).toEqual([
      { deviceId: DEVICE_A, kemPublicKey: "kem-AAAA", name: "laptop", addedAtHlc: first.hlc, addedBy: RECOVERY, status: "trusted" },
      { deviceId: DEVICE_B, kemPublicKey: "kem-BBBB", name: "desktop", addedAtHlc: second.hlc, addedBy: DEVICE_A, status: "trusted" },
    ]);
  });

  it("marks a removed device", () => {
    const entries = directory([first, second, removeOp(3, DEVICE_B, DEVICE_A)]);
    expect(entries.map((e) => [e.name, e.status])).toEqual([["laptop", "trusted"], ["desktop", "removed"]]);
  });

  it("leaves out an add the trust replay ignored", () => {
    const unauthorized = addOp(2, DEVICE_B, DEVICE_B, "intruder");
    expect(directory([first, unauthorized]).map((e) => e.name)).toEqual(["laptop"]);
  });
});
