import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { InitContext } from "../../../src/cli/init-steps/index.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { factaPaths } from "../../../src/home/paths.ts";
import { useWorlds, type FakeWorld } from "../init-steps/context.ts";
import { codexOf, programsThere, settingsOf, setUp, stateOf, uninstall } from "./world.ts";

/* The same home by another path: through a link, as `/var` and `/private/var` are. */

const makeWorld = useWorlds();

const agentFiles = (world: FakeWorld): string[] => [settingsOf(world), stateOf(world), codexOf(world)];

/** `init` named the home `from`; the agents' files now say `to`. */
async function respell(world: FakeWorld, from: string, to: string): Promise<void> {
  for (const file of agentFiles(world)) {
    const text = await readFile(file, "utf8");
    expect(text).toContain(from);
    await writeFile(file, text.replaceAll(from, to));
  }
}

async function linked(): Promise<{ world: FakeWorld; home: string; link: string }> {
  const world = await setUp(await makeWorld());
  const { home } = world.ctx.paths;
  const link = join(world.root, "by-another-name");
  await symlink(home, link);
  return { world, home, link };
}

async function expectAllRemoved(world: FakeWorld, ctx: InitContext): Promise<void> {
  const run = await uninstall(ctx, world);
  expect(run.code).toBe(0);
  expect(run.out).not.toContain("another Facta");
  for (const file of agentFiles(world)) expect(await readFile(file, "utf8"), file).not.toContain("facta.js");
  expect(programsThere(world)).toBe(false);
}

describe.skipIf(process.platform === "win32")("a home registered under another spelling", () => {
  it("is this home's when the agents name it through a link", async () => {
    const { world, home, link } = await linked();
    await respell(world, home, link);
    await expectAllRemoved(world, world.ctx);
  });

  it("is this home's when FACTA_HOME is the link and the agents name what it leads to", async () => {
    const { world, link } = await linked();
    await expectAllRemoved(world, { ...world.ctx, paths: factaPaths({ FACTA_HOME: link }) });
  });

  // What the hook names cannot be resolved then, only its folders above.
  it("is this home's through a link when the version it leads to is deleted", async () => {
    const { world, home, link } = await linked();
    await respell(world, home, link);
    await rm(installLayout(home).versionDir(world.ctx.version), { recursive: true });
    await expectAllRemoved(world, world.ctx);
  });

  it("is not another home's script, also when its version is deleted", async () => {
    const { world } = await linked();
    const other = installLayout(join(world.root, "other-home"));
    await mkdir(other.versionsDir, { recursive: true });
    await symlink(other.versionDir("0.0.1"), other.current); // leads to nothing
    await symlink(join(world.root, "other-home"), join(world.root, "other-by-another-name"));
    const script = installLayout(join(world.root, "other-by-another-name")).entry;
    const toml = `[mcp_servers.facta]\ncommand = "n"\nargs = ["${script}", "mcp"]\n`;
    await writeFile(codexOf(world), toml);
    await uninstall(world.ctx, world);
    expect(await readFile(codexOf(world), "utf8")).toBe(toml);
  });

  it("is not a relative script, whatever the current folder holds", async () => {
    const { world, home } = await linked();
    const script = "current/node_modules/@qvan-studio/facta/bin/facta.js";
    const toml = `[mcp_servers.facta]\ncommand = "n"\nargs = ["${script}", "mcp"]\n`;
    await writeFile(codexOf(world), toml);
    const before = process.cwd();
    process.chdir(home);
    try {
      await uninstall(world.ctx, world);
    } finally {
      process.chdir(before);
    }
    expect(await readFile(codexOf(world), "utf8")).toBe(toml);
  });
});

// Looking upwards for a folder that exists has to end at a root that does not.
describe("a script on a drive or folder that is not there", () => {
  it("is not this home's", async () => {
    const world = await setUp(await makeWorld());
    const root = process.platform === "win32" ? "Q:/made-up" : "/made-up";
    const script = `${root}/current/node_modules/@qvan-studio/facta/bin/facta.js`;
    const toml = `[mcp_servers.facta]\ncommand = "n"\nargs = ["${script}", "mcp"]\n`;
    await writeFile(codexOf(world), toml);
    await uninstall(world.ctx, world);
    expect(await readFile(codexOf(world), "utf8")).toBe(toml);
  });
});
