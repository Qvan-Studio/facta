import { describe, expect, it } from "vitest";
import { parseMcpArgs } from "../../src/cli/commands/mcp.ts";

describe("facta mcp --agent", () => {
  it("defaults to the agent name mcp", () => {
    expect(parseMcpArgs([])).toEqual({ ok: true, agent: "mcp" });
  });

  it.each(["claude-code", "codex", "a", "my.agent_1"])("accepts --agent %s", (agent) => {
    expect(parseMcpArgs(["--agent", agent])).toEqual({ ok: true, agent });
  });

  it.each([["--agent=codex", "codex"]])("accepts the %s form", (arg, agent) => {
    expect(parseMcpArgs([arg])).toEqual({ ok: true, agent });
  });

  it.each([["Upper"], ["has space"], [""], ["x".repeat(65)]])("rejects the agent name %j", (agent) => {
    expect(parseMcpArgs(["--agent", agent])).toMatchObject({ ok: false });
  });

  it("rejects a missing value, unknown flags and positionals", () => {
    expect(parseMcpArgs(["--agent"])).toMatchObject({ ok: false });
    expect(parseMcpArgs(["--nope"])).toMatchObject({ ok: false });
    expect(parseMcpArgs(["extra"])).toMatchObject({ ok: false });
  });
});
