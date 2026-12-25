import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VIEWER_ASSET_FILES } from "../../src/viewer/assets.ts";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/viewer/web");

/** Every way the page could turn text into markup or code. */
const FORBIDDEN = [
  /innerHTML/,
  /outerHTML/,
  /insertAdjacentHTML/,
  /document\s*\.\s*write/,
  /\beval\s*\(/,
  /new\s+Function\b/,
  /createContextualFragment/,
  /DOMParser/,
  /setHTMLUnsafe/,
  /srcdoc/,
];

async function files(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(join(dir, prefix), { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) =>
      entry.isDirectory() ? files(dir, `${prefix}${entry.name}/`) : Promise.resolve([`${prefix}${entry.name}`]),
    ),
  );
  return nested.flat();
}

describe("viewer browser code", () => {
  it("never builds markup or code from a string", async () => {
    const names = await files(WEB);
    expect(names).toContain("main.ts");
    const found: string[] = [];
    for (const name of names) {
      const source = await readFile(join(WEB, name), "utf8");
      for (const pattern of FORBIDDEN) if (pattern.test(source)) found.push(`${name}: ${pattern.source}`);
    }
    expect(found).toEqual([]);
  });

  // A module missing from the list builds but answers 404, and the page stays blank.
  it("has every module and static file in the list of served assets", async () => {
    const built = (await files(WEB)).map((name) => name.replace(/\.ts$/, ".js"));
    expect([...VIEWER_ASSET_FILES].sort()).toEqual(built.sort());
  });
});
