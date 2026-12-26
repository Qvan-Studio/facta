import { describe, expect, it } from "vitest";
import { isOwnEntry } from "../../../src/cli/agents/own-entry.ts";

const posix = { entry: "/h/current/node_modules/@qvan-studio/facta/bin/facta.js", versionsDir: "/h/versions" };
const windows = {
  entry: "C:\\U\\.facta\\current\\node_modules\\@qvan-studio\\facta\\bin\\facta.js",
  versionsDir: "C:\\U\\.facta\\versions",
};

describe("isOwnEntry", () => {
  it.each([posix.entry, "/h/versions/0.1.0/node_modules/@qvan-studio/facta/bin/facta.js"])("takes %s", (path) => {
    expect(isOwnEntry(path, posix, "linux")).toBe(true);
  });

  it.each([
    "/other/current/node_modules/@qvan-studio/facta/bin/facta.js",
    "/h/versions-old/0.1.0/facta.js",
    "/h/versions",
    "/h/versions/../other/facta.js",
    "/H/versions/0.1.0/facta.js",
    "",
  ])("leaves %s", (path) => {
    expect(isOwnEntry(path, posix, "linux")).toBe(false);
  });

  it("ignores case and the separator on Windows", () => {
    expect(isOwnEntry("c:/u/.FACTA/Versions/0.1.0/facta.js", windows, "win32")).toBe(true);
    expect(isOwnEntry(windows.entry.toUpperCase(), windows, "win32")).toBe(true);
    expect(isOwnEntry("C:\\V\\.facta\\versions\\0.1.0\\facta.js", windows, "win32")).toBe(false);
  });
});
