import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { ask } from "../../../src/cli/commands/init.ts";

function streams(): { input: PassThrough; output: PassThrough; shown: () => string } {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk: Buffer) => (text += chunk.toString()));
  return { input, output, shown: () => text };
}

describe("the confirmation question", () => {
  it.each([
    ["y\n", true],
    ["YES\n", true],
    ["n\n", false],
    ["\n", false],
  ])("takes %j as %s", async (typed, expected) => {
    const { input, output, shown } = streams();
    const answer = ask("Go on? [y/N] ", input, output);
    input.end(typed);
    expect(await answer).toBe(expected);
    expect(shown()).toContain("Go on? [y/N] ");
  });

  it("is a no when the input ends without an answer (Ctrl-D)", { timeout: 2_000 }, async () => {
    const { input, output, shown } = streams();
    const answer = ask("Go on? [y/N] ", input, output);
    input.end();
    expect(await answer).toBe(false);
    expect(shown().endsWith("\n")).toBe(true);
  });
});
