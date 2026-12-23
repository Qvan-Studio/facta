import { chmod, lstat, mkdir, readdir, readFile, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentFileError, readJsonObject, readUserFile, renderJson, writeUserFile } from "../../../src/cli/agents/json-file.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const posix = process.platform !== "win32";
const modeOf = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

describe("user files", () => {
  const tempDir = useTempDirs();

  async function file(content: string | Buffer): Promise<{ dir: string; path: string }> {
    const dir = await tempDir();
    const path = join(dir, "settings.json");
    await writeFile(path, content);
    return { dir, path };
  }

  const rewrite = async (path: string, text: string): Promise<void> => writeUserFile(await readUserFile(path), text);

  it("reads a missing file as null and creates it with its directory, without a backup", async () => {
    const path = join(await tempDir(), "sub", "settings.json");
    const read = await readUserFile(path);
    expect(read.text).toBeNull();
    await writeUserFile(read, "new\n");
    expect(await readFile(path, "utf8")).toBe("new\n");
    expect(await readdir(join(path, ".."))).toEqual(["settings.json"]);
    if (posix) expect(await modeOf(path)).toBe(0o600);
  });

  it("writes the backup once and never replaces it", async () => {
    const { path } = await file("first\n");
    await rewrite(path, "second\n");
    await rewrite(path, "third\n");
    expect(await readFile(`${path}.facta-backup`, "utf8")).toBe("first\n");
    expect(await readFile(path, "utf8")).toBe("third\n");
  });

  it("writes nothing when the text is unchanged", async () => {
    const { dir, path } = await file("same\n");
    const before = (await stat(path, { bigint: true })).ino;
    await rewrite(path, "same\n");
    expect(await readdir(dir)).toEqual(["settings.json"]);
    expect((await stat(path, { bigint: true })).ino).toBe(before);
  });

  it.runIf(posix).each([0o644, 0o640, 0o600, 0o664])("keeps mode %o on the file and its backup under a strict umask", async (mode) => {
    const { path } = await file("a\n");
    await chmod(path, mode);
    const previous = process.umask(0o077);
    try {
      await rewrite(path, "b\n");
    } finally {
      process.umask(previous);
    }
    expect(await modeOf(path)).toBe(mode);
    expect(await modeOf(`${path}.facta-backup`)).toBe(mode);
  });

  it.runIf(posix)("writes through a symlink and keeps it", async () => {
    const root = await tempDir();
    await mkdir(join(root, "dotfiles"));
    await mkdir(join(root, "home"));
    const target = join(root, "dotfiles", "settings.json");
    const link = join(root, "home", "settings.json");
    await writeFile(target, "old\n");
    await symlink(join("..", "dotfiles", "settings.json"), link);

    await rewrite(link, "new\n");

    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readlink(link)).toBe(join("..", "dotfiles", "settings.json"));
    expect(await readFile(target, "utf8")).toBe("new\n");
    expect(await readFile(`${link}.facta-backup`, "utf8")).toBe("old\n");
    expect(await readdir(join(root, "dotfiles"))).toEqual(["settings.json"]);
  });

  it.runIf(posix)("creates the target of a dangling symlink instead of replacing the link", async () => {
    const root = await tempDir();
    const link = join(root, "settings.json");
    await symlink("elsewhere.json", link);
    await rewrite(link, "new\n");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(root, "elsewhere.json"), "utf8")).toBe("new\n");
  });

  it("keeps a byte order mark", async () => {
    const { path } = await file("\uFEFF{}\n");
    const read = await readUserFile(path);
    expect(read.text).toBe("{}\n");
    await writeUserFile(read, '{"a":1}\n');
    expect(await readFile(path, "utf8")).toBe('\uFEFF{"a":1}\n');
  });

  it("refuses a file that is not UTF-8, since rewriting it would damage it", async () => {
    const { path } = await file(Buffer.from([0x7b, 0x22, 0xe9, 0x22, 0x7d]));
    await expect(readUserFile(path)).rejects.toThrow(AgentFileError);
  });

  it("detects the line ending", async () => {
    expect((await readUserFile((await file("a\r\nb\r\n")).path)).eol).toBe("\r\n");
    expect((await readUserFile((await file("a\nb\n")).path)).eol).toBe("\n");
  });

  it("parses a JSON object, taking a missing or blank file as empty", async () => {
    expect(readJsonObject(await readUserFile(join(await tempDir(), "none")))).toEqual({});
    expect(readJsonObject(await readUserFile((await file("  \n")).path))).toEqual({});
    expect(readJsonObject(await readUserFile((await file('{"a":[1]}')).path))).toEqual({ a: [1] });
  });

  it.each(["{", '{"a":1,}', "// c\n{}", "[]", "null", '"text"'])("refuses %j without quoting the file", async (content) => {
    const read = await readUserFile((await file(content)).path);
    expect(() => readJsonObject(read)).toThrow(AgentFileError);
    expect(() => readJsonObject(read)).toThrow(read.path);
  });

  it("renders with two spaces, the given line ending and one final newline", () => {
    expect(renderJson({ a: [1] }, "\r\n")).toBe('{\r\n  "a": [\r\n    1\r\n  ]\r\n}\r\n');
  });
});
