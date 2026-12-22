/*
 * The `facta` command dispatcher. Each command loads with a dynamic import(), so `facta hook` and
 * `facta mcp` never load SQLite or ONNX (dependency-cruiser enforces it). Exit codes: 0 clean,
 * 1 fatal, 2 usage, 75 daemon already running. `hook` always exits 0.
 */

type CommandModule = { run(args: readonly string[]): Promise<number> };

const COMMANDS: Readonly<Record<string, () => Promise<CommandModule>>> = {
  daemon: () => import("./commands/daemon.ts"),
  hook: () => import("./commands/hook.ts"),
  mcp: () => import("./commands/mcp.ts"),
};

const USAGE = `Usage: facta <command> [options]\n\nCommands: ${Object.keys(COMMANDS).join(", ")}\n`;

export async function main(argv: readonly string[]): Promise<number> {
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
