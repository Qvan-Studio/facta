import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compareOrderKey, maxByOrderKey, sortByOrderKey, type OrderKeyed } from "../../../src/core/op/order.ts";

const key = (hlc: string, deviceId: string, opId: string): OrderKeyed => ({ hlc, deviceId, opId });
const base = key("000000001-0000", "dev-b", "op-b");

describe("compareOrderKey", () => {
  it("orders by hlc first", () => {
    const later = key("000000002-0000", "dev-a", "op-a");
    expect(compareOrderKey(base, later)).toBe(-1);
    expect(compareOrderKey(later, base)).toBe(1);
  });

  it("breaks an hlc tie by deviceId", () => {
    expect(compareOrderKey(base, key(base.hlc, "dev-c", "op-a"))).toBe(-1);
    expect(compareOrderKey(base, key(base.hlc, "dev-a", "op-z"))).toBe(1);
  });

  it("breaks an hlc and device tie by opId", () => {
    expect(compareOrderKey(base, key(base.hlc, base.deviceId, "op-c"))).toBe(-1);
    expect(compareOrderKey(base, key(base.hlc, base.deviceId, "op-a"))).toBe(1);
  });

  it("returns 0 for equal keys", () => {
    expect(compareOrderKey(base, { ...base })).toBe(0);
  });

  it("compares by UTF-16 code unit, not locale: uppercase sorts before lowercase", () => {
    // localeCompare puts "a" before "B"; code-unit order puts "B" (0x42) before "a" (0x61).
    expect(compareOrderKey(key(base.hlc, "B", "x"), key(base.hlc, "a", "x"))).toBe(-1);
    expect("a".localeCompare("B")).toBeLessThan(0);
  });
});

describe("sortByOrderKey", () => {
  it("returns a new sorted array and leaves a frozen input untouched", () => {
    const input = Object.freeze([
      key("000000002-0000", "d", "o1"),
      key("000000001-0000", "d", "o2"),
      key("000000001-0000", "c", "o3"),
    ]);
    const sorted = sortByOrderKey(input);
    expect(sorted).not.toBe(input);
    expect(sorted.map((k) => k.opId)).toEqual(["o3", "o2", "o1"]);
    expect(input.map((k) => k.opId)).toEqual(["o1", "o2", "o3"]);
  });

  it("gives the same result for any shuffle of the input (property)", async () => {
    const keyArb = fc.record({
      hlc: fc.constantFrom("000000001-0000", "000000001-0001", "000000002-0000"),
      deviceId: fc.constantFrom("A", "B", "a", "b"),
      opId: fc.uuid(),
    });
    const pairArb = fc
      .uniqueArray(keyArb, { selector: (k) => k.opId })
      .chain((items) =>
        fc.tuple(fc.constant(items), fc.shuffledSubarray(items, { minLength: items.length, maxLength: items.length })),
      );
    await fc.assert(
      fc.property(pairArb, ([items, shuffled]) => {
        expect(sortByOrderKey(shuffled)).toEqual(sortByOrderKey(items));
      }),
    );
  });
});

describe("maxByOrderKey", () => {
  it("returns undefined for an empty list and the highest key otherwise", () => {
    expect(maxByOrderKey([])).toBeUndefined();
    const items = [key("000000001-0000", "a", "o1"), key("000000003-0000", "a", "o2"), key("000000002-0000", "z", "o3")];
    expect(maxByOrderKey(items)?.opId).toBe("o2");
  });
});
