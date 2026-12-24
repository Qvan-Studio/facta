import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveInstalledHome } from "../../src/home/installed-home.ts";
import { entryIn, installedEntry, installedNode, nodeIn } from "../../src/home/install-paths.ts";
import { useTempDirs } from "../support/temp-dir.ts";

const INSTALL = {
  version: "0.1.0",
  nodePath: "/usr/local/bin/node",
  installedAt: "2026-01-02T03:04:05.000Z",
  sourceKind: "hoisted",
};

describe("resolveInstalledHome", () => {
  const makeDir = useTempDirs();

  /** An installed home whose `current` leads to the version; `install` overrides install.json. */
  async function installed(install?: string): Promise<{ home: string; versionDir: string; viaCurrent: string }> {
    const home = await makeDir();
    const versionDir = join(home, "versions", "0.1.0");
    await mkdir(join(entryIn(versionDir), ".."), { recursive: true });
    await writeFile(entryIn(versionDir), "");
    await writeFile(join(versionDir, "install.json"), install ?? JSON.stringify({ ...INSTALL, factaHome: home }));
    // A junction on Windows, which needs no special rights; the type is ignored elsewhere.
    await symlink(versionDir, join(home, "current"), "junction");
    return { home, versionDir, viaCurrent: entryIn(join(home, "current")) };
  }

  it("finds factaHome from an entry reached through `current`", async () => {
    const { home, viaCurrent } = await installed();
    expect(await resolveInstalledHome(viaCurrent)).toBe(home);
  });

  it("finds it through a link straight to the entry", async () => {
    const { home, viaCurrent } = await installed();
    const link = join(await makeDir(), "linked");
    await symlink(join(viaCurrent, ".."), link, "junction");
    expect(await resolveInstalledHome(join(link, "facta.js"))).toBe(home);
  });

  it.each([
    ["is not JSON", "{ nope"],
    ["lacks factaHome", JSON.stringify(INSTALL)],
    ["has a relative factaHome", JSON.stringify({ ...INSTALL, factaHome: "rel/home" })],
    ["is another program's", JSON.stringify({ factaHome: "/tmp/x" })],
  ])("is null when install.json %s", async (_name, text) => {
    const { viaCurrent } = await installed(text);
    expect(await resolveInstalledHome(viaCurrent)).toBeNull();
  });

  it("is null for an entry that does not exist, or none", async () => {
    expect(await resolveInstalledHome(join(await makeDir(), "no-such.js"))).toBeNull();
    expect(await resolveInstalledHome(undefined)).toBeNull();
  });

  it("looks no higher than the version directory, five levels up", async () => {
    const home = await makeDir();
    const deep = join(home, "a", "b", "c", "d", "e");
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, "entry.js"), "");
    await writeFile(join(home, "a", "install.json"), JSON.stringify({ ...INSTALL, factaHome: home }));
    expect(await resolveInstalledHome(join(deep, "entry.js"))).toBe(home);
    await mkdir(join(deep, "f"));
    await writeFile(join(deep, "f", "entry.js"), "");
    expect(await resolveInstalledHome(join(deep, "f", "entry.js"))).toBeNull();
  });
});

describe("installedEntry", () => {
  const makeDir = useTempDirs();

  it("is the entry under `current` only when the version there is complete", async () => {
    const home = await makeDir();
    expect(installedEntry(home)).toBeNull();
    await mkdir(join(home, "current"), { recursive: true });
    expect(installedEntry(home)).toBeNull();
    await writeFile(join(home, "current", ".complete"), "");
    expect(installedEntry(home)).toBe(join(home, "current", "node_modules", "@qvan-studio", "facta", "bin", "facta.js"));
  });
});

describe("installedNode", () => {
  const makeDir = useTempDirs();

  it("names bin/node, and node.exe on Windows", () => {
    expect(nodeIn("d", "linux")).toBe(join("d", "bin", "node"));
    expect(nodeIn("d", "win32")).toBe(join("d", "bin", "node.exe"));
  });

  it("is Node under `current` only when the version there is complete and has it", async () => {
    const home = await makeDir();
    const current = join(home, "current");
    expect(installedNode(home)).toBeNull();
    await mkdir(join(current, "bin"), { recursive: true });
    await writeFile(nodeIn(current), "");
    expect(installedNode(home)).toBeNull(); // not complete
    await writeFile(join(current, ".complete"), "");
    expect(installedNode(home)).toBe(nodeIn(current));
    expect(installedNode(home, process.platform === "win32" ? "linux" : "win32")).toBeNull(); // no such file
  });
});
