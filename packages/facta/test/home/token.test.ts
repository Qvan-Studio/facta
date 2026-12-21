import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { factaPaths } from "../../src/home/paths.ts";
import { ensureToken, readToken } from "../../src/home/token.ts";
import { useTempDirs } from "../support/temp-dir.ts";

const posix = process.platform !== "win32";

describe("token", () => {
  const makeDir = useTempDirs();
  const pathsIn = async () => factaPaths({ FACTA_HOME: await makeDir() });

  it("returns null when there is no token", async () => {
    expect(await readToken(await pathsIn())).toBeNull();
  });

  it("creates a 43-character base64url token with mode 0600", async () => {
    const paths = await pathsIn();
    const token = await ensureToken(paths);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await readFile(paths.token, "utf8")).toBe(token);
    if (posix) expect((await stat(paths.token)).mode & 0o777).toBe(0o600);
  });

  it("creates it once: later calls return the same token", async () => {
    const paths = await pathsIn();
    const first = await ensureToken(paths);
    expect(await ensureToken(paths)).toBe(first);
    expect(await readToken(paths)).toBe(first);
  });

  it("agrees across concurrent callers", async () => {
    const paths = await pathsIn();
    const tokens = await Promise.all(Array.from({ length: 8 }, () => ensureToken(paths)));
    expect(new Set(tokens).size).toBe(1);
  });

  it("rejects a corrupt token file", async () => {
    const paths = await pathsIn();
    await writeFile(paths.token, "short", { mode: 0o600 });
    await expect(readToken(paths)).rejects.toThrow(/corrupt/);
  });

  it.runIf(posix)("refuses a token file that others can read", async () => {
    const paths = await pathsIn();
    await ensureToken(paths);
    await chmod(paths.token, 0o644);
    await expect(readToken(paths)).rejects.toThrow(/permissions/);
  });
});
