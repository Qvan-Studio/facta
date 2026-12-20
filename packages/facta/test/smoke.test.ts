import { describe, expect, it } from "vitest";
import * as self from "../src/index.ts";
import * as protocol from "@qvan-studio/facta-protocol";

describe("facta package wiring", () => {
  it("runs under Node, not Bun", () => {
    expect("bun" in process.versions).toBe(false);
  });

  it("loads its own entry and the protocol package by name", () => {
    expect(self).toBeTypeOf("object");
    expect(protocol).toBeTypeOf("object");
  });
});
