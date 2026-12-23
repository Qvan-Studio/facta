import { describe, expect, it } from "vitest";
import { ClaudeCliError } from "../../../src/cli/agents/claude-code.ts";
import { AgentFileError } from "../../../src/cli/agents/json-file.ts";
import { forAgent } from "../../../src/cli/init-steps/agent-failure.ts";
import { StepFailure } from "../../../src/cli/init-steps/contract.ts";

const FILE = "/Users/alex/.claude/settings.json";
const through = (error: unknown) => forAgent(FILE, "paste this", () => Promise.reject(error));

/** As Node raises it; its message quotes a path, which may be a temporary file. */
const systemError = (code: string): Error =>
  Object.assign(new Error(`${code}: made up, open '${FILE}.tmp-1'`), { code, syscall: "open", path: `${FILE}.tmp-1` });

describe("forAgent", () => {
  it("returns what the work returns", async () => {
    expect(await forAgent(FILE, "x", () => Promise.resolve(7))).toBe(7);
  });

  it.each(["EACCES", "EROFS", "EPERM"])("turns a %s into a StepFailure naming the file and the code", async (code) => {
    const failed = through(systemError(code));
    await expect(failed).rejects.toBeInstanceOf(StepFailure);
    await expect(failed).rejects.toMatchObject({ message: `Cannot read or write ${FILE} (${code}).`, manual: "paste this" });
  });

  it.each([new AgentFileError(FILE, "not valid JSON"), new ClaudeCliError("mcp add", "could not add")])(
    "keeps the message of %o",
    async (error) => {
      await expect(through(error)).rejects.toMatchObject({ name: "StepFailure", message: error.message });
    },
  );

  // Node's own programming errors have a code too, but no syscall.
  it.each([
    new TypeError("x is not a function"),
    Object.assign(new TypeError("bad argument"), { code: "ERR_INVALID_ARG_TYPE" }),
    new Error("config.json is invalid at: logLevel"),
    "a string",
  ])("lets %o through as it is", async (error) => {
    await expect(through(error)).rejects.toBe(error);
  });
});
