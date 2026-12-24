/*
 * The `facta` command dispatcher. Each command loads with a dynamic import(), so `facta hook` and
 * `facta mcp` never load SQLite or ONNX (dependency-cruiser enforces it). Exit codes: 0 clean,
 * 1 fatal, 2 usage, 75 daemon already running. `hook` always exits 0.
 */

import { resolveInstalledHome } from "../home/installed-home.ts";

type CommandModule = { run(args: readonly string[]): Promise<number> };

const COMMANDS: Readonly<Record<string, () => Promise<CommandModule>>> = {
  daemon: () => import("./commands/daemon.ts"),
  hook: () => import("./commands/hook.ts"),
  init: () => import("./commands/init.ts"),
  mcp: () => import("./commands/mcp.ts"),
  status: () => import("./commands/status.ts"),
  upgrade: () => import("./commands/upgrade.ts"),
};

const USAGE = `Usage: facta <command> [options]\n\nCommands: ${Object.keys(COMMANDS).join(", ")}\n`;

/** When FACTA_HOME is not set, an installed copy uses the home it was installed into, and so do its child processes. */
async function adoptInstalledHome(): Promise<void> {
  if (process.env.FACTA_HOME !== undefined && process.env.FACTA_HOME !== "") return;
  const home = await resolveInstalledHome(process.argv[1]);
  if (home !== null) process.env.FACTA_HOME = home;
}

export async function main(argv: readonly string[]): Promise<number> {
  await adoptInstalledHome();
  const [command, ...rest] = argv;
  const load = command !== undefined && Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (load === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  return (await load()).run(rest);
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
