import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { npxCommand } from "../../src/home/npx-command.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const HELPER = "packages/facta/src/home/npx-command.ts";

/** `npx`, its flags, then Facta's package. `-relay` and `-protocol` are other packages. */
const COMMAND = /\bnpx\s+((?:-\S+\s+)*)@qvan-studio\/facta(?![\w-])/g;
/** A command put together in source: the text scan cannot see what it names, so only the helper may. */
const BUILT = /\bnpx\s+(?:-\S+\s+)*\$\{/g;

const lineOf = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** The lines of `text` with a command for Facta that lets install scripts run. */
function unflagged(text: string): number[] {
  return [...text.matchAll(COMMAND)]
    .filter(([, flags = ""]) => !flags.split(/\s+/).includes("--ignore-scripts"))
    .map((match) => lineOf(text, match.index));
}

const built = (text: string): number[] => [...text.matchAll(BUILT)].map((match) => lineOf(text, match.index));

async function packageDirs(): Promise<string[]> {
  const entries = await readdir(join(REPO, "packages"), { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(REPO, "packages", entry.name));
}

async function filesIn(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

async function sources(): Promise<string[]> {
  const found = await Promise.all((await packageDirs()).map((dir) => filesIn(join(dir, "src"))));
  return found.flat().filter((path) => /\.(tsx?|[cm]?js|html)$/.test(path));
}

async function documents(): Promise<string[]> {
  const readmes = await Promise.all(
    (await packageDirs()).map(async (dir) =>
      (await readdir(dir)).includes("README.md") ? [join(dir, "README.md")] : [],
    ),
  );
  const docs = (await filesIn(join(REPO, "docs"))).filter((path) => path.endsWith(".md"));
  return [join(REPO, "README.md"), ...docs, ...readmes.flat()];
}

/** `file:line` of everything `find` reports in the files. */
async function scan(paths: string[], find: (text: string) => number[]): Promise<string[]> {
  const found = await Promise.all(
    paths.map(async (path) => {
      const name = relative(REPO, path).replaceAll("\\", "/");
      return find(await readFile(path, "utf8")).map((line) => `${name}:${line}`);
    }),
  );
  return found.flat();
}

describe("the npx command for Facta", () => {
  it("leaves install scripts out, before the package name", () => {
    expect(npxCommand("init")).toBe("npx --ignore-scripts @qvan-studio/facta init");
    expect(npxCommand("upgrade", "latest")).toBe("npx --ignore-scripts @qvan-studio/facta@latest upgrade");
  });

  it("names a pre-release version whole", () => {
    expect(npxCommand("join AAAA --relay http://127.0.0.1:8710", "1.0.0-rc.1")).toBe(
      "npx --ignore-scripts @qvan-studio/facta@1.0.0-rc.1 join AAAA --relay http://127.0.0.1:8710",
    );
  });
});

describe("the scan for commands without --ignore-scripts", () => {
  it.each([
    "Run `npx @qvan-studio/facta init`.",
    "npx --yes @qvan-studio/facta@latest upgrade",
    "npx @qvan-studio/facta@<rc-version> init",
    "npx @qvan-studio/facta --ignore-scripts init",
    "Run `npx\n  @qvan-studio/facta init`.",
  ])("reports %j", (bad) => {
    expect(unflagged(`fine\n${bad}`)).toEqual([2]);
  });

  it.each([
    "npx --ignore-scripts @qvan-studio/facta init",
    "npx --yes --ignore-scripts @qvan-studio/facta@latest upgrade",
    "npx @qvan-studio/facta-relay",
    "never `npx facta`",
  ])("accepts %j", (good) => {
    expect(unflagged(good)).toEqual([]);
  });

  it("reports a command put together from a name", () => {
    expect(built("`npx ${PACKAGE_NAME} init`")).toEqual([1]);
    expect(built("`npx --yes ${PACKAGE_NAME} init`")).toEqual([1]);
  });

  it("finds none in the documents, which do hold the command", async () => {
    const paths = await documents();
    for (const name of ["packages/facta/README.md", "docs/design.md", "docs/runbook.md"]) {
      expect([...(await readFile(join(REPO, name), "utf8")).matchAll(COMMAND)].length, name).toBeGreaterThan(0);
    }
    expect(await scan(paths, unflagged)).toEqual([]);
  });

  it("finds none in any source file, and only the helper puts one together", async () => {
    const paths = await sources();
    expect(paths.map((path) => relative(REPO, path).replaceAll("\\", "/"))).toContain(HELPER);
    expect(await scan(paths, unflagged)).toEqual([]);
    const others = paths.filter((path) => relative(REPO, path).replaceAll("\\", "/") !== HELPER);
    expect(await scan(others, built)).toEqual([]);
  });
});
