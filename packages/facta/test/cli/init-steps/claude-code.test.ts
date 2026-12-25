import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runStep, step, useWorlds, type FakeWorld } from "./context.ts";

const settingsOf = (world: FakeWorld): string => join(world.userHome, ".claude", "settings.json");
const events = async (world: FakeWorld): Promise<string[]> =>
  Object.keys((JSON.parse(await readFile(settingsOf(world), "utf8")) as { hooks: object }).hooks);
const added = (world: FakeWorld): boolean => world.claudeCalls.some((args) => args[1] === "add");

describe("the claude-code step", () => {
  const makeWorld = useWorlds();

  it("with a Claude Code too old for hooks, registers the MCP server and leaves settings.json alone", async () => {
    const world = await makeWorld();
    world.fake.claudeVersion = { code: 0, stdout: "2.1.99 (Claude Code)", stderr: "" };
    const plan = await runStep("claude-code", world.ctx);
    expect(plan.notes).toEqual([
      'Claude Code 2.1.99 is too old for Facta\'s hooks (needs 2.1.139 or newer). Run "claude update", then run init again. The memory tools work without them.',
    ]);
    expect(added(world)).toBe(true);
    expect(existsSync(settingsOf(world))).toBe(false);
    expect((await step("claude-code").plan(world.ctx)).state).toBe("present");
  });

  it("registers the hooks when the version cannot be read, and says which one they need", async () => {
    const world = await makeWorld();
    world.fake.claudeVersion = { code: null, stdout: "", stderr: "timed out" };
    const plan = await runStep("claude-code", world.ctx);
    expect(plan.notes).toEqual(["Could not read the Claude Code version. Facta's hooks need 2.1.139 or newer."]);
    expect(await events(world)).toContain("SessionStart");
  });

  it("adds the Stop hook only while extraction is enabled", async () => {
    const world = await makeWorld();
    await runStep("home", world.ctx);
    await writeFile(world.ctx.paths.config, '{"extraction":{"enabled":true}}');
    await runStep("claude-code", world.ctx);
    expect(await events(world)).toContain("Stop");
    await writeFile(world.ctx.paths.config, '{"extraction":{"enabled":false}}');
    await runStep("claude-code", world.ctx);
    expect(await events(world)).not.toContain("Stop");
    // Not a boolean: an invalid config.json stops init, as any other bad key does.
    await writeFile(world.ctx.paths.config, '{"extraction":{"enabled":"yes"}}');
    await expect(runStep("claude-code", world.ctx)).rejects.toThrow(/extraction\.enabled/);
  });

  it("without the claude command, writes the hooks and gives the command to run by hand", async () => {
    const world = await makeWorld({ claude: "no-cli" });
    const first = await runStep("claude-code", world.ctx);
    expect(first.notes?.join("\n")).toContain(`claude mcp add --transport stdio --scope user facta -- `);
    expect(await events(world)).toContain("SessionStart");
    expect(world.claudeCalls).toEqual([]);
    expect(await step("claude-code").plan(world.ctx)).toMatchObject({ state: "skipped" });
  });
});
