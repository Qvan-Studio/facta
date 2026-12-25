import { describe, expect, it } from "vitest";
import * as self from "@qvan-studio/facta-relay";

describe("relay package wiring", () => {
  it("runs under Node, not Bun", () => {
    expect("bun" in process.versions).toBe(false);
  });

  it("exports its public API by name", () => {
    expect(Object.keys(self).sort()).toEqual(["parseRelayConfig", "runRelayCli", "startRelay"]);
  });
});
