import { describe, expect, it } from "vitest";
import type { DeviceRow } from "../../src/app/device-list.ts";
import { findDevice } from "../../src/cli/device-target.ts";

const row = (deviceId: string, name: string, status: DeviceRow["status"] = "trusted"): DeviceRow => ({
  deviceId,
  name,
  status,
  kemPublicKey: "AAAA",
  addedAtHlc: "0mjuohs00-0000",
  addedBy: "R".repeat(43),
  current: false,
  addedByName: null,
});

const laptop = row("aaaa1111", "laptop");
const desktop = row("aaaa2222", "desktop");
const other = row("bbbb3333", "desktop");
const gone = row("cccc4444", "old", "removed");
const rows = [laptop, desktop, other, gone];

describe("findDevice", () => {
  it("finds one by its exact name or by the start of its id", () => {
    expect(findDevice(rows, "laptop")).toEqual({ kind: "one", row: laptop });
    expect(findDevice(rows, "bbbb")).toEqual({ kind: "one", row: other });
  });

  it("finds none: not by part of a name, and no removed device", () => {
    expect(findDevice(rows, "lap")).toEqual({ kind: "none" });
    expect(findDevice(rows, "old")).toEqual({ kind: "none" });
    expect(findDevice(rows, "cccc")).toEqual({ kind: "none" });
  });

  it("lists several: one name twice, or a prefix of two ids", () => {
    expect(findDevice(rows, "desktop")).toEqual({ kind: "many", rows: [desktop, other] });
    expect(findDevice(rows, "aaaa")).toEqual({ kind: "many", rows: [laptop, desktop] });
  });
});
