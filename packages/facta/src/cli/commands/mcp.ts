import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { factaPaths } from "../../home/paths.ts";
import { connectToDaemon, ensureDaemon } from "../../mcp/autostart.ts";
import { createDaemonLink } from "../../mcp/daemon-link.ts";
import { createFactaMcpServer } from "../../mcp/server.ts";

/*
 * `facta mcp [--agent <name>]`: the stdio MCP server an agent tool starts. stdout carries protocol
 * messages only; diagnostics go to stderr when FACTA_DEBUG=1 and never include memory text.
 */

const DEFAULT_AGENT = "mcp";
const AGENT_PATTERN = /^[a-z0-9._-]{1,64}$/;

export type McpArgs = { ok: true; agent: string } | { ok: false; message: string };

/** The `--agent` syntax. #26's registration test parses the arguments it renders with this. */
export function parseMcpArgs(args: readonly string[]): McpArgs {
  try {
    const { values } = parseArgs({ args: [...args], options: { agent: { type: "string" } }, allowPositionals: false, strict: true });
    const agent = values.agent ?? DEFAULT_AGENT;
    if (!AGENT_PATTERN.test(agent)) return { ok: false, message: "--agent must match [a-z0-9._-]{1,64}" };
    return { ok: true, agent };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "invalid arguments" };
  }
}

export async function run(args: readonly string[]): Promise<number> {
  const parsed = parseMcpArgs(args);
  if (!parsed.ok) {
    process.stderr.write(`facta mcp: ${parsed.message}\n`);
    return 2;
  }
  const debug = process.env.FACTA_DEBUG === "1" ? (line: string): void => void process.stderr.write(`facta mcp: ${line}\n`) : undefined;
  // The home is only read here: creating it is `facta init`'s and the daemon's job.
  const paths = factaPaths();
  const stopping = new AbortController();
  // Loaded only when no daemon answers. An installed service starts it; the shim spawns one otherwise.
  const startService = async (): Promise<boolean> => (await import("../wire.ts")).startInstalledService(paths);
  const ensure = () => ensureDaemon({ paths, connect: () => connectToDaemon(paths), startService, signal: stopping.signal });
  const link = createDaemonLink({ paths, ensure });
  link.warm();
  serveStdio(() => createFactaMcpServer({ link, agent: parsed.agent, env: process.env, cwd: process.cwd(), ...(debug === undefined ? {} : { debug }) }));

  // Closing the connection is all the shim does on the way out: the daemon is shared and keeps running.
  return new Promise<number>((resolve) => {
    const stop = (): void => {
      stopping.abort(); // first, and synchronous: the process exits as soon as this promise resolves
      void link.close();
      resolve(0);
    };
    process.stdin.once("end", stop);
    process.stdin.once("close", stop);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
