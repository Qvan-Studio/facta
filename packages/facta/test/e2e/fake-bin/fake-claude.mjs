import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/*
 * The `claude` CLI of the install E2E: `--version`, and `mcp add` / `mcp remove` in user scope, on
 * the state file Claude Code keeps. Every argv goes to $FAKE_CLAUDE_LOG as one JSON line. Everything
 * else, `mcp get` included, exits 1.
 */

const args = process.argv.slice(2);
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify(args)}\n`);

const stateFile = join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");

function readState() {
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  return 1;
}

const save = (state, servers) => writeFileSync(stateFile, `${JSON.stringify({ ...state, mcpServers: servers }, null, 2)}\n`);

/** `mcp add --transport stdio --scope user <name> -- <command> <args...>` */
function add() {
  const separator = args.indexOf("--");
  const [name, command, ...rest] = [args[separator - 1], ...args.slice(separator + 1)];
  if (separator < 0 || command === undefined) return fail("expected <name> -- <command> [args...]");
  const state = readState();
  const servers = state.mcpServers ?? {};
  if (Object.hasOwn(servers, name)) return fail(`MCP server ${name} already exists in user config`);
  save(state, { ...servers, [name]: { type: "stdio", command, args: rest, env: {} } });
  return 0;
}

/** `mcp remove <name> --scope user` */
function remove() {
  const name = args[2];
  const state = readState();
  const { [name]: found, ...others } = state.mcpServers ?? {};
  if (found === undefined) return fail(`No MCP server named "${name}" in user scope`);
  save(state, others);
  return 0;
}

function main() {
  if (args[0] === "--version") {
    process.stdout.write("2.1.357 (Claude Code)\n");
    return 0;
  }
  if (args[0] === "mcp" && args[1] === "add") return add();
  if (args[0] === "mcp" && args[1] === "remove") return remove();
  return fail(`fake claude: unsupported command: ${args.join(" ")}`);
}

process.exitCode = main();
