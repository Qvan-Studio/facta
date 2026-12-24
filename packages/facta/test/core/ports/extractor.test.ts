import { describe, expect, it } from "vitest";
import { MemoryKindSchema } from "../../../src/core/op/schemas.ts";
import { ExtractorError, type ExtractorErrorCode } from "../../../src/core/ports/index.ts";

describe("ExtractorError", () => {
  it.each<[ExtractorErrorCode, boolean]>([
    ["unreachable", true], ["timeout", true], ["rate_limited", true], ["server_error", true],
    ["auth", false], ["model_not_found", false], ["bad_request", false], ["missing_api_key", false],
  ])("%s is retryable: %s", (code, retryable) => {
    const error = new ExtractorError(code, null, "made up");
    expect([error.code, error.status, error.retryable]).toEqual([code, null, retryable]);
  });

  it("lists the five memory kinds", () => {
    expect(MemoryKindSchema.options).toEqual(["fact", "preference", "convention", "decision", "gotcha"]);
  });
});
