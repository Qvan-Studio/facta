/*
 * The `facta` command dispatcher. Each command loads with a dynamic import(), so `facta hook` and
 * `facta mcp` never load SQLite or ONNX (dependency-cruiser enforces it). The installed `bin/facta.js`
 * runs `hook` from its bundle (`cli/hook-entry.ts`) and never loads this file for it. Exit codes: 0 clean,
 * 1 fatal, 2 usage, 75 daemon already running. `hook` always exits 0. `--version` reads no home.
 */

import { FACTA_VERSION } from "../ipc/version.ts";
import { adoptInstalledHome } from "./adopt-home.ts";

type CommandModule = { run(args: readonly string[]): Promise<number> };

const COMMANDS: Readonly<Record<string, () => Promise<CommandModule>>> = {
  daemon: () => import("./commands/daemon.ts"),
  device: () => import("./commands/device.ts"),
  hook: () => import("./commands/hook.ts"),
  init: () => import("./commands/init.ts"),
  join: () => import("./commands/join.ts"),
  mcp: () => import("./commands/mcp.ts"),
  pair: () => import("./commands/pair.ts"),
  pull: () => import("./commands/pull.ts"),
  push: () => import("./commands/push.ts"),
  recovery: () => import("./commands/recovery.ts"),
  relay: () => import("./commands/relay.ts"),
  status: () => import("./commands/status.ts"),
  sync: () => import("./commands/sync.ts"),
  uninstall: () => import("./commands/uninstall.ts"),
  upgrade: () => import("./commands/upgrade.ts"),
  viewer: () => import("./commands/viewer.ts"),
};

const USAGE = `Usage: facta <command> [options]\n       facta --version\n\nCommands: ${Object.keys(COMMANDS).join(", ")}\n`;

export async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === "--version") {
    process.stdout.write(`${FACTA_VERSION}\n`);
    return 0;
  }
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
