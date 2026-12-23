import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { findExecutable } from "../../../src/cli/agents/find-executable.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const posix = process.platform !== "win32";

describe("findExecutable", () => {
  const tempDir = useTempDirs();

  async function put(dir: string, name: string, mode = 0o755): Promise<string> {
    await mkdir(dir, { recursive: true });
    const file = join(dir, name);
    await writeFile(file, "");
    await chmod(file, mode);
    return file;
  }

  describe.runIf(posix)("on POSIX", () => {
    it("returns the first executable on PATH", async () => {
      const root = await tempDir();
      const first = await put(join(root, "a"), "claude");
      await put(join(root, "b"), "claude");
      const env = { PATH: [join(root, "none"), join(root, "a"), join(root, "b")].join(delimiter) };
      expect(await findExecutable("claude", env, "linux")).toBe(first);
    });

    it("skips a file without the execute bit and a directory of that name", async () => {
      const root = await tempDir();
      await put(join(root, "a"), "claude", 0o644);
      await mkdir(join(root, "b", "claude"), { recursive: true });
      const found = await put(join(root, "c"), "claude");
      const env = { PATH: ["a", "b", "c"].map((dir) => join(root, dir)).join(delimiter) };
      expect(await findExecutable("claude", env, "linux")).toBe(found);
    });

    it("ignores relative and empty PATH entries", async () => {
      const root = await tempDir();
      await put(root, "claude");
      const env = { PATH: ["", relative(process.cwd(), root), "."].join(delimiter) };
      expect(await findExecutable("claude", env, "linux")).toBeNull();
    });

    it("returns null without a PATH", async () => {
      expect(await findExecutable("claude", {}, "linux")).toBeNull();
    });
  });

  describe("on Windows", () => {
    it("tries the extensions of PATHEXT in order, reading Path in any case", async () => {
      const root = await tempDir();
      const cmd = await put(root, "claude.cmd");
      await put(root, "claude"); // npm also writes a shell script of this name
      expect(await findExecutable("claude", { Path: `"${root}"` }, "win32")).toBe(cmd);
      const exe = await put(root, "claude.exe");
      expect(await findExecutable("claude", { Path: root, PATHEXT: ".EXE;.CMD" }, "win32")).toBe(exe);
      expect(await findExecutable("claude", { Path: root, PATHEXT: ".CMD;.EXE" }, "win32")).toBe(cmd);
    });

    it("ignores extensions that cannot be run directly", async () => {
      const root = await tempDir();
      await put(root, "claude.js");
      expect(await findExecutable("claude", { PATH: root, PATHEXT: ".JS" }, "win32")).toBeNull();
    });
  });
});
