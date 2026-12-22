import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertPrivateFile, ensurePrivateDir, writeFileAtomic } from "../../src/home/secure-fs.ts";
import { useTempDirs } from "../support/temp-dir.ts";

const posix = process.platform !== "win32";
const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

describe("ensurePrivateDir", () => {
  const makeDir = useTempDirs();

  it("creates a missing directory (and parents) with mode 0700", async () => {
    const dir = join(await makeDir(), "a", "b");
    await ensurePrivateDir(dir);
    expect((await stat(dir)).isDirectory()).toBe(true);
    // Windows has no POSIX modes (the profile ACL applies), so the mode checks run on POSIX only.
    if (posix) expect(await mode(dir)).toBe(0o700);
  });

  it.runIf(posix)("narrows an existing directory that group or others can reach", async () => {
    const dir = await makeDir();
    await chmod(dir, 0o755);
    await ensurePrivateDir(dir);
    expect(await mode(dir)).toBe(0o700);
  });

  it.runIf(posix)("refuses a symlink", async () => {
    const root = await makeDir();
    await mkdir(join(root, "real"));
    await symlink(join(root, "real"), join(root, "link"));
    await expect(ensurePrivateDir(join(root, "link"))).rejects.toThrow(/symbolic link/);
  });

  it("refuses a regular file", async () => {
    const file = join(await makeDir(), "f");
    await writeFile(file, "x");
    await expect(ensurePrivateDir(file)).rejects.toThrow();
  });
  // A directory owned by another user cannot be created without root, so that refusal is not
  // exercised here; the uid check is the same one that guards the symlink case above.
});

describe("writeFileAtomic", () => {
  const makeDir = useTempDirs();

  it("writes the bytes with mode 0600 and leaves no temp file", async () => {
    const dir = await makeDir();
    const file = join(dir, "out.json");
    await writeFileAtomic(file, "hello");
    expect(await readFile(file, "utf8")).toBe("hello");
    if (posix) expect(await mode(file)).toBe(0o600);
    expect(await readdir(dir)).toEqual(["out.json"]);
  });

  it("replaces an existing file in one step", async () => {
    const file = join(await makeDir(), "out");
    await writeFileAtomic(file, "one");
    await writeFileAtomic(file, "two");
    expect(await readFile(file, "utf8")).toBe("two");
  });

  it("removes its temp file when the rename fails", async () => {
    const dir = await makeDir();
    await mkdir(join(dir, "target")); // renaming a file over a directory fails
    await expect(writeFileAtomic(join(dir, "target"), "x")).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["target"]);
  });
});

describe("assertPrivateFile", () => {
  const makeDir = useTempDirs();

  it.runIf(posix)("accepts 0600 and rejects group or other bits", async () => {
    const file = join(await makeDir(), "k");
    await writeFile(file, "x", { mode: 0o600 });
    await expect(assertPrivateFile(file)).resolves.toBeUndefined();
    await chmod(file, 0o640);
    await expect(assertPrivateFile(file)).rejects.toThrow(/permissions/);
  });

  it("rejects a missing file", async () => {
    await expect(assertPrivateFile(join(await makeDir(), "nope"))).rejects.toThrow();
  });
});
