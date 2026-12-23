import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  claudeMcpCommand,
  claudePaths,
  detectClaudeCode,
  matchesClaudeMcp,
  readClaudeMcp,
  registerClaudeMcp,
} from "../../../src/cli/agents/claude-code.ts";
import { parseMcpArgs } from "../../../src/cli/commands/mcp.ts";
import type { Exec, ExecResult } from "../../../src/cli/exec.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const NODE = "/opt/homebrew/bin/node";
const ENTRY = "/Users/alex/.facta/current/node_modules/@qvan-studio/facta/bin/facta.js";
const SERVER = { nodePath: NODE, entry: ENTRY };
const ARGS = [ENTRY, "mcp", "--agent", "claude-code"];
const CLAUDE = "/usr/local/bin/claude";
const ADD = [CLAUDE, "mcp", "add", "--transport", "stdio", "--scope", "user", "facta", "--", NODE, ...ARGS];
const REMOVE = [CLAUDE, "mcp", "remove", "facta", "--scope", "user"];

/** Behaves like 2.1.357: `add` fails when the server exists, `remove` when it does not. */
function fakeClaude(stateFile: string): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const result = (code: number, stderr = ""): ExecResult => ({ code, stdout: "", stderr });
  const exec: Exec = async (program, args) => {
    calls.push([program, ...args]);
    const state = await readFile(stateFile, "utf8").then(
      (text) => JSON.parse(text) as { mcpServers?: Record<string, unknown> },
      () => ({ mcpServers: {} }),
    );
    const servers = { ...state.mcpServers };
    if (args[1] === "add") {
      if (servers.facta !== undefined) return result(1, "MCP server facta already exists in user config");
      const [command, ...rest] = args.slice(args.indexOf("--") + 1);
      servers.facta = { type: "stdio", command, args: rest, env: {} };
    } else {
      if (servers.facta === undefined) return result(1, 'No MCP server named "facta" in user scope');
      delete servers.facta;
    }
    await writeFile(stateFile, JSON.stringify({ ...state, mcpServers: servers }));
    return result(0);
  };
  return { exec, calls };
}

describe("claudePaths", () => {
  it("uses ~/.claude and ~/.claude.json by default, also for an empty variable", () => {
    for (const env of [{}, { CLAUDE_CONFIG_DIR: "" }]) {
      expect(claudePaths(env, "/Users/alex")).toEqual({
        configDir: join("/Users/alex", ".claude"),
        settingsFile: join("/Users/alex", ".claude", "settings.json"),
        stateFile: join("/Users/alex", ".claude.json"),
      });
    }
  });

  it("moves both files into CLAUDE_CONFIG_DIR", () => {
    expect(claudePaths({ CLAUDE_CONFIG_DIR: "/srv/claude" }, "/Users/alex")).toEqual({
      configDir: "/srv/claude",
      settingsFile: join("/srv/claude", "settings.json"),
      stateFile: join("/srv/claude", ".claude.json"),
    });
  });
});

describe("detectClaudeCode", () => {
  const tempDir = useTempDirs();
  const platform = process.platform;

  it("tells apart a CLI on PATH, a config directory alone and nothing", async () => {
    const home = await tempDir();
    const bin = await tempDir();
    expect(await detectClaudeCode({ PATH: bin }, home, platform)).toEqual({ state: "absent" });

    await mkdir(join(home, ".claude"));
    expect(await detectClaudeCode({ PATH: bin }, home, platform)).toEqual({ state: "no-cli" });

    const program = join(bin, platform === "win32" ? "claude.cmd" : "claude");
    await writeFile(program, "");
    await chmod(program, 0o755);
    expect(await detectClaudeCode({ PATH: bin }, join(home, "nobody"), platform)).toEqual({ state: "cli", program });
  });
});

describe("Claude Code MCP registration", () => {
  const tempDir = useTempDirs();
  let stateFile: string;
  beforeEach(async () => {
    stateFile = join(await tempDir(), ".claude.json");
  });

  const register = async (claude: ReturnType<typeof fakeClaude>) =>
    registerClaudeMcp({ exec: claude.exec, claude: CLAUDE, stateFile, ...SERVER });
  const registered = (server: object): string => JSON.stringify({ numStartups: 3, mcpServers: { other: { command: "x" }, facta: server } });

  it("renders arguments `facta mcp` accepts", () => {
    expect(parseMcpArgs(ARGS.slice(2))).toEqual({ ok: true, agent: "claude-code" });
  });

  it.each([
    ["no file", null],
    ["no mcpServers", "{}"],
    ["only other servers", '{"mcpServers":{"other":{"command":"x"}}}'],
  ])("adds the server when there is %s", async (_name, content) => {
    if (content !== null) await writeFile(stateFile, content);
    const claude = fakeClaude(stateFile);
    expect(await readClaudeMcp(stateFile)).toEqual({ state: "absent" });
    expect(await register(claude)).toBe("added");
    expect(claude.calls).toEqual([ADD]);
    expect(await readClaudeMcp(stateFile)).toEqual({ state: "registered", command: NODE, args: ARGS });
  });

  it("runs nothing when the same command is registered", async () => {
    await writeFile(stateFile, registered({ type: "stdio", command: NODE, args: ARGS, env: { A: "1" } }));
    const claude = fakeClaude(stateFile);
    expect(matchesClaudeMcp(await readClaudeMcp(stateFile), SERVER)).toBe(true);
    expect(await register(claude)).toBe("present");
    expect(claude.calls).toEqual([]);
  });

  it.each([
    ["another node", { command: "/usr/bin/node", args: ARGS }],
    ["other arguments", { command: NODE, args: [ENTRY, "mcp"] }],
    ["an http server", { type: "http", url: "http://localhost:1" }],
  ])("removes, then adds, when %s is registered", async (_name, server) => {
    await writeFile(stateFile, registered(server));
    const claude = fakeClaude(stateFile);
    expect(matchesClaudeMcp(await readClaudeMcp(stateFile), SERVER)).toBe(false);
    expect(await register(claude)).toBe("replaced");
    expect(claude.calls).toEqual([REMOVE, ADD]);
  });

  it.each(["{ not json", "[]", '{"mcpServers":[]}'])("goes through the CLI and ignores a failed remove on %j", async (content) => {
    await writeFile(stateFile, content);
    expect(await readClaudeMcp(stateFile)).toEqual({ state: "unknown" });
    const calls: string[][] = [];
    const exec: Exec = async (program, args) => {
      calls.push([program, ...args]);
      return { code: args[1] === "remove" ? 1 : 0, stdout: "", stderr: "" };
    };
    expect(await registerClaudeMcp({ exec, claude: CLAUDE, stateFile, ...SERVER })).toBe("added");
    expect(calls).toEqual([REMOVE, ADD]);
  });

  it("never writes the state file itself", async () => {
    await writeFile(stateFile, registered({ command: "old" }));
    const exec: Exec = async () => ({ code: 0, stdout: "", stderr: "" });
    await registerClaudeMcp({ exec, claude: CLAUDE, stateFile, ...SERVER });
    expect(await readFile(stateFile, "utf8")).toBe(registered({ command: "old" }));
    expect(await readdir(join(stateFile, ".."))).toEqual([".claude.json"]);
  });

  it.each([
    [1, "boom", "boom"],
    [null, "timed out after 30000 ms", "timed out"],
  ])("fails with the CLI's message when add ends with %s", async (code, stderr, message) => {
    const exec: Exec = async () => ({ code, stdout: "", stderr });
    await expect(registerClaudeMcp({ exec, claude: CLAUDE, stateFile, ...SERVER })).rejects.toThrow(message);
  });
});

describe("claudeMcpCommand", () => {
  const command = "claude mcp add --transport stdio --scope user facta --";

  it("leaves plain paths bare", () => {
    expect(claudeMcpCommand({ ...SERVER, platform: "darwin" })).toBe(`${command} ${NODE} ${ENTRY} mcp --agent claude-code`);
  });

  it("quotes spaces and quotes for a POSIX shell", () => {
    const text = claudeMcpCommand({ nodePath: "/a b/node", entry: "/Users/o'neil/$x.js", platform: "linux" });
    expect(text).toBe(`${command} '/a b/node' '/Users/o'\\''neil/$x.js' mcp --agent claude-code`);
  });

  it("double quotes Windows paths with spaces", () => {
    const text = claudeMcpCommand({ nodePath: "C:\\Program Files\\nodejs\\node.exe", entry: "C:\\facta\\facta.js", platform: "win32" });
    expect(text).toBe(`${command} "C:\\Program Files\\nodejs\\node.exe" C:\\facta\\facta.js mcp --agent claude-code`);
  });
});
