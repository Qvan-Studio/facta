import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { terminalPrompt } from "../../src/cli/prompts/terminal.ts";
import { TEST_PHRASE } from "../adapters/crypto-noble/support.ts";

/* The recovery phrase is typed without an echo. */

describe("askHidden", () => {
  function terminal() {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined });
    const output = Object.assign(new PassThrough(), { isTTY: true });
    let shown = "";
    output.on("data", (chunk: Buffer) => void (shown += chunk.toString()));
    return { input, prompt: terminalPrompt(input, output), shown: () => shown };
  }

  it("returns the line and writes nothing typed", async () => {
    const { input, prompt, shown } = terminal();

    const answer = prompt.askHidden("Recovery phrase (24 words): ");
    input.write(`${TEST_PHRASE}\r`);

    expect(await answer).toBe(TEST_PHRASE);
    expect(shown()).toBe("Recovery phrase (24 words): \n");
  });

  it("echoes nothing while a mistake is corrected", async () => {
    const { input, prompt, shown } = terminal();

    const answer = prompt.askHidden("? ");
    input.write("abandom\x7fn\r");

    expect(await answer).toBe("abandon");
    expect(shown()).toBe("? \n");
  });

  it("rejects when the input closes instead", async () => {
    const { input, prompt, shown } = terminal();

    const answer = prompt.askHidden("? ");
    input.write("secret");
    input.end();

    await expect(answer).rejects.toThrow("the input closed");
    expect(shown()).not.toContain("secret");
  });
});
