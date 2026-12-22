import { describe, expect, it } from "vitest";
import { parseLongMemEvalDate } from "../../src/longmemeval/dates.ts";

describe("parseLongMemEvalDate", () => {
  it("reads the dataset format as UTC", () => {
    expect(parseLongMemEvalDate("2023/04/10 (Mon) 23:07")).toBe("2023-04-10T23:07:00.000Z");
  });

  it.each(["", "2023-04-10 23:07", "2023/04/10 23:07", "2023/04/10 (Monday) 23:07", "2023/04/10 (Mon) 23:07:11"])(
    "throws on malformed input %j",
    (input) => {
      expect(() => parseLongMemEvalDate(input)).toThrow(/date/i);
    },
  );

  it("throws on a calendar-invalid date", () => {
    expect(() => parseLongMemEvalDate("2023/13/45 (Mon) 25:61")).toThrow(/date/i);
  });
});
