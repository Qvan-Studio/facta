import { describe, expect, it } from "vitest";
import { advanceFrontier } from "../../../src/core/sync/frontier.ts";
import { hlcAt, testDeviceId } from "../../support/ops.ts";

const A = testDeviceId("dev-a");
const B = testDeviceId("dev-b");

describe("advanceFrontier", () => {
  it("keeps the highest hlc per device, whatever the order of the headers", () => {
    const next = advanceFrontier({}, [
      { deviceId: A, hlc: hlcAt(2000) },
      { deviceId: B, hlc: hlcAt(1000) },
      { deviceId: A, hlc: hlcAt(1000, 5) },
    ]);
    expect(next).toEqual({ [A]: hlcAt(2000), [B]: hlcAt(1000) });
  });

  it("never moves a device backwards and keeps devices it was not given", () => {
    const before = { [A]: hlcAt(5000), [B]: hlcAt(1) };
    expect(advanceFrontier(before, [{ deviceId: A, hlc: hlcAt(10) }])).toEqual(before);
  });

  it("returns a new object and leaves the input alone", () => {
    const before = { [A]: hlcAt(1) };
    const next = advanceFrontier(before, [{ deviceId: A, hlc: hlcAt(2) }]);
    expect(next).not.toBe(before);
    expect(before).toEqual({ [A]: hlcAt(1) });
  });
});
