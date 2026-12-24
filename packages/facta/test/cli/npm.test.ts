import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inherit, npmCommand } from "../../src/cli/npm.ts";
import { useTempDirs } from "../support/temp-dir.ts";

describe("running npm and npx", () => {
  const tempDir = useTempDirs();

  it("leaves the PATH lookup to the system where the current directory is not searched", async () => {
    const env = { PATH: "/made-up/bin" };
    expect(await npmCommand({ platform: "linux", env, home: "/made-up/home" }, "npx", ["--yes", "x"])).toEqual({
      program: "npx",
      args: ["--yes", "x"],
      options: { cwd: "/made-up/home", env },
    });
  });

  // cmd.exe looks in the current directory first, and npm.cmd starts `node` by that name too.
  it.each(["npm", "npx"] as const)("finds %s on PATH, away from the current directory, on Windows", async (name) => {
    const dir = await tempDir();
    await writeFile(join(dir, `${name}.cmd`), "made up");
    const env = { Path: `.;${dir}`, PATHEXT: ".CMD" };
    expect(await npmCommand({ platform: "win32", env, home: "C:\\made-up\\.facta" }, name, ["view"])).toEqual({
      program: join(dir, `${name}.cmd`),
      args: ["view"],
      options: { cwd: "C:\\made-up\\.facta", env: { ...env, NoDefaultCurrentDirectoryInExePath: "1" } },
    });
  });

  it("says so when there is no npm on PATH, rather than trying the bare name", async () => {
    const env = { PATH: "." };
    await expect(npmCommand({ platform: "win32", env, home: "C:\\h" }, "npm", [])).rejects.toThrow("npm was not found on PATH");
  });

  it("hands a relative FACTA_HOME on as the home it resolved to, as the working directory changes", async () => {
    const { options } = await npmCommand({ platform: "linux", env: { FACTA_HOME: "rel" }, home: "/made-up/rel" }, "npm", []);
    expect(options.env.FACTA_HOME).toBe("/made-up/rel");
  });

  it("runs in the working directory and environment it is given", async () => {
    const dir = await tempDir();
    const code = "require('node:fs').writeFileSync('seen', process.env.MADE_UP)";
    expect(await inherit(process.execPath, ["-e", code], { cwd: dir, env: { MADE_UP: "yes" } })).toBe(0);
    await expect(readFile(join(dir, "seen"), "utf8")).resolves.toBe("yes");
  });
});
