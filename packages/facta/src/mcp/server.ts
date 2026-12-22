import { McpServer } from "@modelcontextprotocol/server";
import { METHODS, type ClientContext } from "../ipc/methods.ts";
import { FACTA_VERSION } from "../ipc/version.ts";
import { DaemonToolError, type DaemonLink } from "./daemon-link.ts";
import { capText } from "./format.ts";
import { TOOLS, type ToolDef } from "./tools.ts";
import { resolveWorkdir } from "./workdir.ts";

export interface FactaMcpServerDeps {
  link: DaemonLink;
  /** Written into every memory's origin: `claude-code`, `codex`, or `mcp`. */
  agent: string;
  env: NodeJS.ProcessEnv;
  /** The shim's own working directory, the last resort for the repository scope. */
  cwd: string;
  /** Diagnostics for FACTA_DEBUG=1. Receives method names and error codes only, never memory text. */
  debug?: (line: string) => void;
}

type ToolReply =
  | { content: { type: "text"; text: string }[]; structuredContent: Record<string, unknown> }
  | { content: { type: "text"; text: string }[]; isError: true };

const GENERIC_FAILURE = "The Facta tool failed unexpectedly.";

async function runTool(def: ToolDef, args: Record<string, unknown>, deps: FactaMcpServerDeps): Promise<ToolReply> {
  const ctx: ClientContext = {
    cwd: resolveWorkdir(typeof args.cwd === "string" ? args.cwd : undefined, deps.env, deps.cwd),
    agent: deps.agent,
  };
  try {
    const result = await deps.link.call(def.method, def.params(args, ctx) as never);
    return {
      content: [{ type: "text", text: capText(def.render(result, args)) }],
      structuredContent: result as Record<string, unknown>,
    };
  } catch (error) {
    const known = error instanceof DaemonToolError;
    deps.debug?.(`${def.method} failed (${known ? (error.code ?? "no code") : "unexpected"})`);
    return { content: [{ type: "text", text: known ? error.message : GENERIC_FAILURE }], isError: true };
  }
}

/** The MCP server: one registration loop over TOOLS. No domain logic; the daemon owns it. */
export function createFactaMcpServer(deps: FactaMcpServerDeps): McpServer {
  // `logger: {}` discards SDK diagnostics: the default is `console`, and stdout is the protocol channel.
  const server = new McpServer({ name: "facta", version: FACTA_VERSION }, { capabilities: { tools: {} }, logger: {} });
  for (const def of TOOLS) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.inputSchema,
        outputSchema: METHODS[def.method].result,
        annotations: def.annotations,
      },
      ((args: Record<string, unknown>) => runTool(def, args, deps)) as never,
    );
  }
  return server;
}
