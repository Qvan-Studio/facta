import { describe, expect, it } from "vitest";
import { parseHookArgs } from "../../src/cli/commands/hook.ts";
import { renderClaudeCodeHooks } from "../../src/hook/settings-template.ts";

/** The snippet of issue #23, which #26 writes into the user's settings.json. */
function snippet(program: string, prefix: readonly string[], includeStop: boolean): unknown {
  const entry = (event: string, extra: object) => ({
    hooks: [{ type: "command", command: program, args: [...prefix, "hook", event], ...extra }],
  });
  return {
    hooks: {
      SessionStart: [entry("session-start", { timeout: 2 })],
      UserPromptSubmit: [entry("prompt", { timeout: 2 })],
      SessionEnd: [entry("session-end", {})],
      ...(includeStop ? { Stop: [entry("stop", { async: true, timeout: 2 })] } : {}),
    },
  };
}

const INPUTS = [
  { platform: "POSIX", program: "/home/dev/.facta/current/bin/facta", prefixArgs: [] },
  {
    platform: "Windows",
    program: "C:\\nodejs\\node.exe",
    prefixArgs: ["C:\\facta\\current\\node_modules\\@qvan-studio\\facta\\bin\\facta.js"],
  },
];

describe.each(INPUTS)("renderClaudeCodeHooks ($platform)", ({ program, prefixArgs }) => {
  it.each([false, true])("equals the snippet (includeStop %s)", (includeStop) => {
    expect(renderClaudeCodeHooks({ program, prefixArgs, includeStop })).toStrictEqual(snippet(program, prefixArgs, includeStop));
  });

  it("renders arguments `facta hook` accepts", () => {
    const { hooks } = renderClaudeCodeHooks({ program, prefixArgs, includeStop: true });
    const commands = Object.values(hooks).flatMap((groups) => groups.flatMap((group) => group.hooks));
    expect(commands).toHaveLength(4);
    for (const { args } of commands) {
      expect(args[prefixArgs.length]).toBe("hook");
      expect(parseHookArgs(args.slice(prefixArgs.length + 1))).toMatchObject({ ok: true });
    }
  });
});

describe("parseHookArgs", () => {
  it.each([[[]], [["nope"]], [["prompt", "extra"]], [["--help"]], [["toString"]]])("refuses %j", (args) => {
    expect(parseHookArgs(args)).toEqual({ ok: false });
  });
});
