import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli/hook-entry.ts";

const calls: string[] = [];
vi.mock("../../src/cli/adopt-home.ts", () => ({ adoptInstalledHome: async () => void calls.push("adopt") }));
// The real `run` installs process-wide handlers that exit: not in a test worker.
vi.mock("../../src/cli/commands/hook.ts", () => ({
  run: async (args: readonly string[]) => {
    calls.push(`run ${args.join(" ")}`);
    return 0;
  },
}));

describe("the bundled hook's entry", () => {
  afterEach(() => void calls.splice(0));

  it("finds the installed home before it runs the hook", async () => {
    expect(await main(["prompt"])).toBe(0);
    expect(calls).toEqual(["adopt", "run prompt"]);
  });
});
