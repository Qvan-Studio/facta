import { describe, expect, it } from "vitest";
import * as self from "../src/index.ts";
import * as facta from "@qvan-studio/facta";

describe("eval package wiring", () => {
  it("runs under Node, not Bun", () => {
    expect("bun" in process.versions).toBe(false);
  });

  it("loads its own entry and the facta package by name", () => {
    expect(self).toBeTypeOf("object");
    expect(facta).toBeTypeOf("object");
  });
});
