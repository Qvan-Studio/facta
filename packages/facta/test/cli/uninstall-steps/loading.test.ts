import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * `uninstall` deletes the copy it may be running from, so nothing it runs after planning may load a
 * module. There is no installed copy of the sources to run here, so this reads them: the command,
 * the steps and all they import statically. `wire.ts` is left out: the command loads it before it
 * plans, and it keeps its own lazy loads, which `uninstall` does not reach.
 */

const SRC = join(dirname(fileURLToPath(import.meta.url)), "../../../src");
const COMMAND = join(SRC, "cli/commands/uninstall.ts");
const STATIC = /^(?:import|export)\s+(?!type\b)[^"';]*?from\s+"(\.[^"]+)"/gm;
const DYNAMIC = /\bimport\(\s*"([^"]+)"/g;

async function reached(entry: string, seen = new Map<string, string[]>()): Promise<Map<string, string[]>> {
  if (seen.has(entry)) return seen;
  const source = await readFile(entry, "utf8");
  seen.set(entry, [...source.matchAll(DYNAMIC)].map((match) => match[1] as string));
  for (const match of source.matchAll(STATIC)) await reached(resolve(dirname(entry), match[1] as string), seen);
  return seen;
}

describe("what uninstall loads", () => {
  it("is everything before the first step: only the command loads lazily, and only wire.ts", async () => {
    const modules = await reached(COMMAND);
    // The scan follows the imports: without the steps and what they use it would prove nothing.
    for (const file of ["cli/uninstall-steps/programs.ts", "cli/install/prune-versions.ts", "cli/step-runner.ts"]) {
      expect([...modules.keys()]).toContain(join(SRC, file));
    }
    const lazy = [...modules].filter(([, loads]) => loads.length > 0);
    expect(lazy).toEqual([[COMMAND, ["../wire.ts"]]]);
  });
});
