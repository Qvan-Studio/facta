import { lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "smol-toml";
import { beforeEach, describe, expect, it } from "vitest";
import { applyCodex, codexConfigPath, codexSnippet, detectCodex, planCodex, readCodexMcp } from "../../../src/cli/agents/codex.ts";
import { AgentFileError } from "../../../src/cli/agents/json-file.ts";
import { parseMcpArgs } from "../../../src/cli/commands/mcp.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const NODE = "/opt/homebrew/bin/node";
const ENTRY = "/Users/alex/.facta/current/node_modules/@qvan-studio/facta/bin/facta.js";
const ARGS = [ENTRY, "mcp", "--agent", "codex"];
const SERVER = { nodePath: NODE, entry: ENTRY };
const SNIPPET = `[mcp_servers.facta]
command = "${NODE}"
args = [ "${ENTRY}", "mcp", "--agent", "codex" ]
startup_timeout_sec = 20
`;
const USER_PART = `# my config
model = "o9"   # keep
big = 9007199254740993
ratio = 2.0
since = 1979-05-27

[profiles.work]
note = """
[mcp_servers.facta]
"""

[mcp_servers.other]
command = "other"
args = []
`;

describe("Codex paths", () => {
  const tempDir = useTempDirs();

  it("is in CODEX_HOME, else ~/.codex", () => {
    expect(codexConfigPath({ CODEX_HOME: "/srv/codex" }, "/Users/alex")).toBe(join("/srv/codex", "config.toml"));
    expect(codexConfigPath({ CODEX_HOME: "" }, "/Users/alex")).toBe(join("/Users/alex", ".codex", "config.toml"));
  });

  it("counts Codex as installed when that directory exists", async () => {
    const home = await tempDir();
    expect(await detectCodex({}, home)).toBe(false);
    await mkdir(join(home, ".codex"));
    expect(await detectCodex({}, home)).toBe(true);
    expect(await detectCodex({ CODEX_HOME: join(home, "none") }, home)).toBe(false);
  });
});

describe("codexSnippet", () => {
  it("is the registration, with arguments `facta mcp` accepts", () => {
    expect(codexSnippet(SERVER)).toBe(SNIPPET);
    expect(parseMcpArgs(ARGS.slice(2))).toEqual({ ok: true, agent: "codex" });
  });

  it("escapes Windows paths and quotes", () => {
    const server = { nodePath: "C:\\Program Files\\nodejs\\node.exe", entry: 'C:\\a "b"\\facta.js' };
    const table = (parse(codexSnippet(server)) as { mcp_servers: { facta: { command: string; args: string[] } } }).mcp_servers.facta;
    expect([table.command, table.args[0]]).toEqual([server.nodePath, server.entry]);
  });
});

describe("Codex config", () => {
  const tempDir = useTempDirs();
  let dir: string;
  let configFile: string;
  beforeEach(async () => {
    dir = await tempDir();
    configFile = join(dir, "config.toml");
  });

  const options = () => ({ configFile, ...SERVER });
  const text = (): Promise<string> => readFile(configFile, "utf8");

  async function expectSecondRunToChangeNothing(): Promise<void> {
    const before = await text();
    const inode = (await stat(configFile, { bigint: true })).ino;
    expect(await planCodex(options())).toEqual({ state: "present" });
    await applyCodex(options());
    expect(await text()).toBe(before);
    expect((await stat(configFile, { bigint: true })).ino).toBe(inode);
  }

  async function apply(content: string): Promise<string> {
    await writeFile(configFile, content);
    expect(await planCodex(options())).toEqual({ state: "change" });
    expect(await text()).toBe(content);
    await applyCodex(options());
    return text();
  }

  it("creates the file when there is none", async () => {
    configFile = join(dir, ".codex", "config.toml");
    expect(await readCodexMcp(configFile)).toEqual({ state: "absent" });
    await applyCodex(options());
    expect(await text()).toBe(SNIPPET);
    expect(await readCodexMcp(configFile)).toEqual({ state: "registered", command: NODE, args: ARGS });
    await expectSecondRunToChangeNothing();
  });

  it("appends to the user's file, which stays as written", async () => {
    expect(await apply(USER_PART)).toBe(`${USER_PART}\n${SNIPPET}`);
    expect(await readFile(`${configFile}.facta-backup`, "utf8")).toBe(USER_PART);
    await expectSecondRunToChangeNothing();
  });

  it("replaces an old table and its env, keeping the user's keys and the next table", async () => {
    const old = `[ mcp_servers."facta" ]
command = "/old/node"
args = ["/old/facta.js"]
enabled = false
tool_timeout_sec = 90.0
limit = 9007199254740993
[mcp_servers.facta.env]
FACTA_DEBUG = "1"

# the other one
[mcp_servers.other]
command = "other"
`;
    const result = await apply(`model = "o9"\n\n${old}`);
    expect(result).toBe(`model = "o9"


# the other one
[mcp_servers.other]
command = "other"

[mcp_servers.facta]
command = "${NODE}"
args = [ "${ENTRY}", "mcp", "--agent", "codex" ]
enabled = false
tool_timeout_sec = 90.0
limit = 9007199254740993
startup_timeout_sec = 20

[mcp_servers.facta.env]
FACTA_DEBUG = "1"
`);
    await expectSecondRunToChangeNothing();
  });

  it("starts over from an HTTP server, whose keys Codex refuses next to a command", async () => {
    expect(await apply('[mcp_servers.facta]\nurl = "https://mcp.example.com"\nbearer_token_env_var = "TOKEN"\n')).toBe(SNIPPET);
  });

  it("keeps a startup timeout the user set", async () => {
    const result = await apply('[mcp_servers.facta]\ncommand = "/old/node"\nstartup_timeout_sec = 60\n');
    expect(result).toContain("startup_timeout_sec = 60\n");
  });

  it("takes the same command and arguments as present, whatever else the table says", async () => {
    await writeFile(configFile, `mcp_servers = { facta = { command = "${NODE}", args = ${JSON.stringify(ARGS)}, enabled = false } }\n`);
    await expectSecondRunToChangeNothing();
    expect(await readdir(dir)).toEqual(["config.toml"]);
  });

  it("keeps CRLF line endings", async () => {
    const content = USER_PART.replaceAll("\n", "\r\n");
    expect(await apply(content)).toBe(`${content}\r\n${SNIPPET.replaceAll("\n", "\r\n")}`);
    await expectSecondRunToChangeNothing();
  });

  it.each([
    ["an inline mcp_servers table", 'mcp_servers = { other = { command = "x" } }\n'],
    ["an inline facta table", 'mcp_servers = { facta = { command = "old" } }\n'],
    ["dotted keys", 'mcp_servers.facta.command = "old"\n'],
    ["dotted keys in a table", '[mcp_servers]\nfacta.command = "old"\n'],
    ["an array of tables", '[[mcp_servers.facta]]\ncommand = "old"\n'],
    ["mcp_servers that is no table", 'mcp_servers = "no"\n'],
  ])("does not write %s, and asks for the change by hand", async (_name, content) => {
    await writeFile(configFile, content);
    const plan = await planCodex(options());
    expect(plan).toMatchObject({ state: "manual", reason: expect.stringContaining(configFile) as string });
    await expect(applyCodex(options())).rejects.toThrow(AgentFileError);
    expect(await text()).toBe(content);
    expect(await readdir(dir)).toEqual(["config.toml"]);
  });

  it("aborts on invalid TOML without writing, backing up or quoting the file", async () => {
    const content = 'token = "sk-made-up\n';
    await writeFile(configFile, content);
    for (const attempt of [() => planCodex(options()), () => applyCodex(options()), () => readCodexMcp(configFile)]) {
      const error = await attempt().then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(AgentFileError);
      expect((error as Error).message).toContain("line 1");
      expect((error as Error).message).not.toContain("sk-made-up");
    }
    expect(await text()).toBe(content);
    expect(await readdir(dir)).toEqual(["config.toml"]);
  });

  it.runIf(process.platform !== "win32")("keeps a symlinked config.toml a symlink", async () => {
    const target = join(dir, "dotfile.toml");
    await writeFile(target, 'model = "o9"\n');
    await symlink(target, configFile);
    await applyCodex(options());
    expect((await lstat(configFile)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe(`model = "o9"\n\n${SNIPPET}`);
  });
});
