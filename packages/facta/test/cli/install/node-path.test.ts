import { describe, expect, it } from "vitest";
import { stableNodePath } from "../../../src/cli/install/node-path.ts";

const CELLAR = "/opt/homebrew/Cellar/node/24.12.0/bin/node";
const OPT = "/opt/homebrew/opt/node/bin/node";

/** A file system where each key resolves to its value; anything else does not exist. */
const links =
  (table: Record<string, string>) =>
  (path: string): Promise<string> => {
    const target = table[path];
    return target === undefined ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })) : Promise.resolve(target);
  };

describe("stableNodePath", () => {
  it("uses Homebrew's opt link for a Cellar Node", async () => {
    expect(await stableNodePath(CELLAR, links({ [CELLAR]: CELLAR, [OPT]: CELLAR }))).toBe(OPT);
  });

  it("works for a versioned formula under another prefix", async () => {
    const cellar = "/home/linuxbrew/.linuxbrew/Cellar/node@24/24.12.0_1/bin/node";
    const opt = "/home/linuxbrew/.linuxbrew/opt/node@24/bin/node";
    expect(await stableNodePath(cellar, links({ [cellar]: cellar, [opt]: cellar }))).toBe(opt);
  });

  it("keeps the Cellar path when the opt link points to another version", async () => {
    const other = "/opt/homebrew/Cellar/node/25.0.0/bin/node";
    expect(await stableNodePath(CELLAR, links({ [CELLAR]: CELLAR, [OPT]: other }))).toBe(CELLAR);
  });

  it("keeps the Cellar path when there is no opt link", async () => {
    expect(await stableNodePath(CELLAR, links({ [CELLAR]: CELLAR }))).toBe(CELLAR);
  });

  it.each([
    "/usr/local/bin/node",
    "/Users/alex/.nvm/versions/node/v24.12.0/bin/node",
    "C:\\Program Files\\nodejs\\node.exe",
    "/opt/homebrew/Cellar/node/24.12.0/libexec/bin/node",
  ])("leaves %s as it is", async (path) => {
    // A realpath that would accept anything: only the Cellar shape may be rewritten.
    expect(await stableNodePath(path, () => Promise.resolve("same"))).toBe(path);
  });
});
