import { describe, expect, it } from "vitest";
import { sessionEligibility } from "../../src/core/session-eligibility.ts";

describe("sessionEligibility", () => {
  it("is eligible inside a repository with an interactive entrypoint", () => {
    expect(sessionEligibility({ gitTopLevel: "/work/repo", entrypoint: "cli" })).toEqual({ eligible: true });
  });

  it("is ineligible outside a repository", () => {
    expect(sessionEligibility({ gitTopLevel: null, entrypoint: "cli" })).toEqual({
      eligible: false,
      reason: "outside_git_repo",
    });
  });

  it("is ineligible for a non-interactive entrypoint inside a repository", () => {
    expect(sessionEligibility({ gitTopLevel: "/work/repo", entrypoint: "sdk-cli" })).toEqual({
      eligible: false,
      reason: "non_interactive",
    });
  });

  it("reports outside_git_repo first when both fail", () => {
    expect(sessionEligibility({ gitTopLevel: null, entrypoint: "sdk-cli" })).toEqual({
      eligible: false,
      reason: "outside_git_repo",
    });
  });

  it("is ineligible when the entrypoint is missing", () => {
    expect(sessionEligibility({ gitTopLevel: "/work/repo", entrypoint: undefined })).toEqual({
      eligible: false,
      reason: "non_interactive",
    });
  });

  it.each(["cli", "claude-vscode", "claude-desktop"])("accepts %s", (entrypoint) => {
    expect(sessionEligibility({ gitTopLevel: "/r", entrypoint }).eligible).toBe(true);
  });
});
