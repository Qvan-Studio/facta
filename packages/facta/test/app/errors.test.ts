import { describe, expect, it } from "vitest";
import { AppError, ConflictError, InvalidInputError, NotFoundError, WritesBlockedError } from "../../src/app/index.ts";
import { ClockAheadError, clockAdvice } from "../../src/core/ports/clock.ts";

describe("app errors", () => {
  it("carry stable codes and fields", () => {
    const cases: readonly [AppError, string][] = [
      [new InvalidInputError("text", "bad"), "invalid_input"],
      [new NotFoundError("id-1"), "not_found"],
      [new ConflictError(), "conflict"],
      [new WritesBlockedError(new ClockAheadError(400_000)), "writes_blocked"],
    ];
    for (const [error, code] of cases) {
      expect(error).toBeInstanceOf(AppError);
      expect(error).toBeInstanceOf(Error);
      expect(error.code).toBe(code);
    }
    expect(new InvalidInputError("text", "bad").field).toBe("text");
    expect(new NotFoundError("id-1").id).toBe("id-1");
    expect(new WritesBlockedError(new ClockAheadError(400_000)).aheadMs).toBe(400_000);
  });

  it("says once what to do about a clock that blocks writes", () => {
    const error = new WritesBlockedError(new ClockAheadError(600_000));
    expect(error.message).toBe(`Writes are blocked. ${clockAdvice(600_000)}`);
  });
});
