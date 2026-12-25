import { describe, expect, it } from "vitest";
import { INIT_STEPS } from "../../../src/cli/init-steps/index.ts";
import { snapshot, useWorlds } from "./context.ts";

describe("the init steps", () => {
  const makeWorld = useWorlds();

  it("run in the documented order", () => {
    expect(INIT_STEPS.map((step) => step.name)).toEqual([
      "preflight",
      "home",
      "token",
      "identity",
      "recovery-phrase",
      "config",
      "model",
      "version",
      "launchers",
      "current",
      "service",
      "daemon-refresh",
      "claude-code",
      "codex",
    ]);
  });

  it.each(["cli", "no-cli"] as const)("plan against an empty home without creating anything (claude %s)", async (claude) => {
    const world = await makeWorld({ claude });
    const before = await snapshot(world.root);
    for (const step of INIT_STEPS) await step.plan(world.ctx);
    expect(await snapshot(world.root)).toEqual(before);
    expect(world.claudeCalls.filter((args) => args[0] !== "--version")).toEqual([]);
    expect(world.fake).toMatchObject({ modelPresent: false, shutdowns: 0 });
  });
});
