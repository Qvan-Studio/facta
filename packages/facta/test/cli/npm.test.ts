import { describe, expect, it } from "vitest";
import { npmCommand } from "../../src/cli/npm.ts";

describe("running npm and npx", () => {
  it("runs the program itself where it is one", () => {
    expect(npmCommand("linux", {}, "npx", ["--yes", "x"])).toEqual({ program: "npx", args: ["--yes", "x"] });
  });

  // npm and npx are batch files on Windows, which Node does not spawn without a shell.
  it("goes through cmd.exe /d /s /c on Windows", () => {
    expect(npmCommand("win32", { ComSpec: "C:\\Windows\\cmd.exe" }, "npx", ["--yes", "x"])).toEqual({
      program: "C:\\Windows\\cmd.exe",
      args: ["/d", "/s", "/c", "npx --yes x"],
    });
    expect(npmCommand("win32", {}, "npm", ["view"]).program).toBe("cmd.exe");
  });
});
