import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { planCodex } from "../../../src/cli/agents/codex.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

// A correct remover never reaches these checks, so a faulty one is the only way to see that they are there.
const removed = vi.hoisted(() => ({ text: "" }));
vi.mock("../../../src/cli/agents/toml-table.ts", () => ({ removeTables: () => removed.text }));

describe("the check before writing config.toml", () => {
  const tempDir = useTempDirs();

  it.each([
    ["loses the user's content", 'model = "changed"\n'],
    ["leaves a Facta subtable behind", 'model = "o9"\n[mcp_servers.facta.extra]\nx = 1\n'],
  ])("refuses the result of a removal that %s", async (_name, result) => {
    removed.text = result;
    const dir = await tempDir();
    const configFile = join(dir, "config.toml");
    await writeFile(configFile, 'model = "o9"\n');
    expect(await planCodex({ configFile, nodePath: "/n", entry: "/e" })).toMatchObject({ state: "manual" });
    expect(await readFile(configFile, "utf8")).toBe('model = "o9"\n');
    expect(await readdir(dir)).toEqual(["config.toml"]);
  });
});
