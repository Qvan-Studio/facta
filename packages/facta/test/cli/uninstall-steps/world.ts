import { existsSync } from "node:fs";
import { join } from "node:path";
import { planSteps, applySteps } from "../../../src/cli/step-runner.ts";
import type { InitContext } from "../../../src/cli/init-steps/index.ts";
import { uninstallSteps } from "../../../src/cli/uninstall-steps/index.ts";
import { runStep, type FakeWorld } from "../init-steps/context.ts";

/* A fake world that `init` has set up, and `uninstall --yes` over it. */

const SET_UP = ["home", "token", "identity", "config", "version", "launchers", "current", "service", "claude-code", "codex"];

export async function setUp(world: FakeWorld): Promise<FakeWorld> {
  const ctx = { ...world.ctx, installService: true };
  for (const name of SET_UP) await runStep(name, ctx);
  world.fake.service.calls.length = 0;
  world.claudeCalls.length = 0;
  Object.assign(world.fake, { daemonVersion: null, shutdowns: 0 }); // a test says when a daemon runs
  return world;
}

export interface Uninstalled {
  readonly code: number;
  readonly out: string;
}

export async function uninstall(ctx: InitContext, world: FakeWorld, purge = false): Promise<Uninstalled> {
  const out: string[] = [];
  const context = { ...ctx, print: (line: string) => out.push(`  ${line}`) };
  world.printed.length = 0;
  const code = await applySteps(await planSteps(uninstallSteps(purge), context), context, (line) => out.push(line));
  return { code, out: out.join("\n") };
}

export const settingsOf = (world: FakeWorld): string => join(world.userHome, ".claude", "settings.json");
export const codexOf = (world: FakeWorld): string => join(world.userHome, ".codex", "config.toml");
export const stateOf = (world: FakeWorld): string => join(world.userHome, ".claude.json");
export const programsThere = (world: FakeWorld): boolean => existsSync(world.ctx.factaEntry);
