import { describe, expect, it } from "vitest";
import { FACTA_VERSION, IPC_PROTOCOL_VERSION, isCompatible } from "../../src/ipc/version.ts";

describe("ipc version", () => {
  it("is compatible when the majors are equal, whatever the minors", () => {
    expect(isCompatible("1.0", "1.0")).toBe(true);
    expect(isCompatible("1.0", "1.7")).toBe(true);
  });

  it("is incompatible across majors", () => {
    expect(isCompatible("1.0", "2.0")).toBe(false);
    expect(isCompatible("2.3", "1.3")).toBe(false);
  });

  it("is incompatible when either side is malformed", () => {
    expect(isCompatible("1", "1.0")).toBe(false);
    expect(isCompatible("x.y", "x.y")).toBe(false);
    expect(isCompatible("", "")).toBe(false);
  });

  it("exports the protocol and package versions", () => {
    expect(IPC_PROTOCOL_VERSION).toBe("1.0");
    expect(FACTA_VERSION).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/);
  });
});
