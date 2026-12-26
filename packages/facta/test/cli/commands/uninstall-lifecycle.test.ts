import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runInit } from "../../../src/cli/commands/init.ts";
import { runUninstall } from "../../../src/cli/commands/uninstall.ts";
import type { InitContext } from "../../../src/cli/init-steps/index.ts";
import { daemonAccess } from "../../../src/cli/wire.ts";
import { readDaemonInfo } from "../../../src/home/daemon-info.ts";
import { readToken } from "../../../src/home/token.ts";
import { connectDaemon, type DaemonClient } from "../../../src/ipc/client.ts";
import { waitUntil } from "../../helpers/process.ts";
import { useWorlds, type FakeWorld } from "../init-steps/context.ts";

/*
 * `init`, a real daemon with a real database, `uninstall`, `init` again: the memories are still
 * there, and `--purge` leaves no home behind. Agents, service and model are the fakes.
 */

const MAIN = join(fileURLToPath(new URL(".", import.meta.url)), "../../../src/cli/main.ts");
const children: ChildProcess[] = [];
const makeWorld = useWorlds();

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

/** Every variable that could point the daemon at the developer's own setup is set to the world's. */
function startDaemon({ ctx, userHome }: FakeWorld): ChildProcess {
  const child = spawn(process.execPath, [MAIN, "daemon"], {
    env: {
      ...process.env,
      HOME: userHome,
      USERPROFILE: userHome,
      FACTA_HOME: ctx.paths.home,
      CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
      CODEX_HOME: join(userHome, ".codex"),
    },
    stdio: "ignore",
  });
  children.push(child);
  return child;
}

async function connected(world: FakeWorld, child: ChildProcess): Promise<DaemonClient> {
  const { paths } = world.ctx;
  expect(await waitUntil(async () => (await readDaemonInfo(paths))?.pid === child.pid, 15_000)).toBe(true);
  return connectDaemon({ socketPath: paths.socket, token: (await readToken(paths)) ?? "" });
}

const context = (world: FakeWorld): InitContext => ({ ...world.ctx, daemon: daemonAccess(world.ctx.paths) });

async function init(world: FakeWorld): Promise<number> {
  const io = { platform: world.ctx.platform, arch: world.ctx.arch, isTTY: false, out: () => undefined, err: () => undefined };
  return runInit(["--yes", "--no-service"], {
    ...io,
    confirm: () => Promise.resolve(true),
    createContext: () => Promise.resolve(context(world)),
  });
}

async function uninstall(world: FakeWorld, args: readonly string[]): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const code = await runUninstall(args, {
    platform: world.ctx.platform,
    arch: world.ctx.arch,
    isTTY: false,
    out: (line) => out.push(line),
    err: (line) => out.push(line),
    ask: () => Promise.resolve(null),
    createContext: ({ print }) => Promise.resolve({ ...context(world), print, syncDevice: () => ({ kind: "none" }) }),
  });
  return { code, out: out.join("\n") };
}

const MEMORY = "The made-up project Acme builds with a made-up tool called quux.";

describe("init, uninstall, init", () => {
  it("keeps the memories, and --purge then leaves no home", { timeout: 60_000 }, async () => {
    const world = await makeWorld();
    const { paths, factaEntry } = world.ctx;
    expect(await init(world)).toBe(0);
    const first = startDaemon(world);
    let client = await connected(world, first);
    const { id } = await client.call("memory.remember", { ctx: { agent: "claude-code" }, text: MEMORY, scope: "global" });
    client.close();

    expect(await uninstall(world, ["--yes"])).toMatchObject({ code: 0 });
    expect(await waitUntil(() => first.exitCode !== null, 10_000)).toBe(true);
    expect(existsSync(factaEntry)).toBe(false);
    expect(existsSync(paths.db)).toBe(true);

    expect(await init(world)).toBe(0);
    expect(existsSync(factaEntry)).toBe(true);
    const second = startDaemon(world);
    client = await connected(world, second);
    const { versions } = await client.call("memory.history", { ctx: { agent: "claude-code" }, id });
    client.close();
    expect(JSON.stringify(versions)).toContain(MEMORY);

    const purged = await uninstall(world, ["--yes", "--purge"]);
    expect(purged.out).not.toContain("✗");
    expect(purged.code).toBe(0);
    expect(await waitUntil(() => second.exitCode !== null, 10_000)).toBe(true);
    // Init, a daemon run and a stored memory: nothing that Facta made is left.
    expect(existsSync(paths.home)).toBe(false);
  });
});
