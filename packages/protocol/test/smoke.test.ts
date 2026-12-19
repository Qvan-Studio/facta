import { describe, expect, it } from "vitest";
import * as self from "../src/index.ts";

describe("protocol package wiring", () => {
  it("runs under Node, not Bun", () => {
    expect("bun" in process.versions).toBe(false);
  });

  it("loads its own entry", () => {
    expect(self).toBeTypeOf("object");
  });
});
