import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyHooks, planHooksRemoval, removeHooks } from "../../../src/cli/agents/claude-code.ts";
import { applyCodex, planCodexRemoval, removeCodex } from "../../../src/cli/agents/codex.ts";
import { AgentFileError } from "../../../src/cli/agents/json-file.ts";
import { isOwnEntry } from "../../../src/cli/agents/own-entry.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";

/* Taking Facta out of the user's agent files. Everything that is not this home's stays byte for byte. */

const layout = installLayout("/made-up/home");
const other = installLayout("/made-up/other-home");
const owns = (script: string): boolean => isOwnEntry(script, layout, "linux");
const server = { nodePath: "/made-up/node", entry: layout.entry };

let dir: string;
let settings: string;
let config: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "f-rm-"));
  settings = join(dir, "settings.json");
  config = join(dir, "config.toml");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const read = (path: string): Promise<string> => readFile(path, "utf8");
const json = (value: unknown, eol = "\n"): string => `${JSON.stringify(value, null, 2)}\n`.replaceAll("\n", eol);
const handler = (entry: string): object => ({ type: "command", command: "/made-up/node", args: [entry, "hook", "stop"] });
const mine = { type: "command", command: "echo", args: ["made up"] };

const USERS = {
  env: { ACME: "made-up" },
  hooks: {
    SessionStart: [{ matcher: "x", hooks: [mine] }],
    PreToolUse: [],
  },
};

describe("removing the Claude Code hooks", () => {
  const install = (): Promise<void> => applyHooks({ ...server, settingsFile: settings, includeStop: true });

  it.each(["\n", "\r\n"])("gives back the user's file as it was, with %j line ends and a byte order mark", async (eol) => {
    const before = `\uFEFF${json(USERS, eol)}`;
    await writeFile(settings, before);
    await install();
    expect(await planHooksRemoval(settings, owns)).toEqual({ own: true, foreign: [] });
    await removeHooks(settings, owns);
    expect(await read(settings)).toBe(before);
  });

  it("removes `hooks` when nothing but Facta's was in it", async () => {
    await writeFile(settings, json({ model: "made-up" }));
    await install();
    await removeHooks(settings, owns);
    expect(await read(settings)).toBe(json({ model: "made-up" }));
  });

  it("keeps the user's handler that shares a group, and an empty event that was never Facta's", async () => {
    await writeFile(settings, json({ hooks: { Stop: [{ hooks: [mine, handler(layout.entry)] }], PreToolUse: [] } }));
    await removeHooks(settings, owns);
    expect(await read(settings)).toBe(json({ hooks: { Stop: [{ hooks: [mine] }], PreToolUse: [] } }));
  });

  it("takes a version's own path as this home's", async () => {
    const pinned = join(layout.versionsDir, "0.1.0", "node_modules/@qvan-studio/facta/bin/facta.js");
    await writeFile(settings, json({ hooks: { Stop: [{ hooks: [handler(pinned)] }] } }));
    await removeHooks(settings, owns);
    expect(await read(settings)).toBe(json({}));
  });

  it("leaves the hooks of another home and names them", async () => {
    const before = json({ hooks: { Stop: [{ hooks: [handler(other.entry)] }] } });
    await writeFile(settings, before);
    expect(await planHooksRemoval(settings, owns)).toEqual({ own: false, foreign: [other.entry] });
    await removeHooks(settings, owns);
    expect(await read(settings)).toBe(before);
  });

  it("writes nothing to a file without Facta's hooks, even an unusual one", async () => {
    for (const before of ['{"hooks":{}}', '{"hooks":[]}', '{"hooks":{"Stop":"odd"}}', "", "{}"]) {
      await writeFile(settings, before);
      expect(await planHooksRemoval(settings, owns)).toEqual({ own: false, foreign: [] });
      await removeHooks(settings, owns);
      expect(await read(settings)).toBe(before);
    }
  });

  it("refuses a file that is not JSON and leaves it", async () => {
    await writeFile(settings, "{ not json");
    await expect(planHooksRemoval(settings, owns)).rejects.toThrow(AgentFileError);
    await expect(removeHooks(settings, owns)).rejects.toThrow(AgentFileError);
    expect(await read(settings)).toBe("{ not json");
  });

  it.skipIf(process.platform === "win32")("writes through a link, which stays a link", async () => {
    const target = join(dir, "dotfiles.json");
    await writeFile(target, json({ model: "made-up", hooks: { Stop: [{ hooks: [handler(layout.entry)] }] } }));
    await symlink(target, settings);
    await removeHooks(settings, owns);
    expect((await lstat(settings)).isSymbolicLink()).toBe(true);
    expect(await read(target)).toBe(json({ model: "made-up" }));
  });
});

describe("removing the Codex table", () => {
  const install = (): Promise<void> => applyCodex({ ...server, configFile: config });
  const USER_TOML = '# mine\nmodel = "made-up"\n\n[mcp_servers.other]\ncommand = "x" # keep\n';

  it.each(["\n", "\r\n"])("gives back the user's file as it was, with %j line ends", async (eol) => {
    const before = USER_TOML.replaceAll("\n", eol);
    await writeFile(config, before);
    await install();
    expect(await planCodexRemoval(config, owns)).toEqual({ state: "change" });
    await removeCodex(config, owns);
    expect(await read(config)).toBe(before);
  });

  it("removes the subtables and keeps what comes after", async () => {
    const before = `[mcp_servers.facta]\ncommand = "n"\nargs = [${JSON.stringify(layout.entry)}]\n\n[mcp_servers.facta.env]\nA = "1"\n\n# about b\n[b]\nc = 1\n`;
    await writeFile(config, before);
    await removeCodex(config, owns);
    // The blank line before each removed header stays, as `init`'s rewrite leaves it too.
    expect(await read(config)).toBe("\n\n# about b\n[b]\nc = 1\n");
  });

  it("is absent without a file, and without the table", async () => {
    expect(await planCodexRemoval(config, owns)).toEqual({ state: "absent" });
    await writeFile(config, USER_TOML);
    expect(await planCodexRemoval(config, owns)).toEqual({ state: "absent" });
    await removeCodex(config, owns);
    expect(await read(config)).toBe(USER_TOML);
  });

  it("leaves the table of another home", async () => {
    const before = `[mcp_servers.facta]\ncommand = "n"\nargs = [${JSON.stringify(other.entry)}, "mcp"]\n`;
    await writeFile(config, before);
    expect(await planCodexRemoval(config, owns)).toEqual({ state: "foreign", script: other.entry });
    await removeCodex(config, owns);
    expect(await read(config)).toBe(before);
  });

  it("leaves a server named facta that runs something else", async () => {
    await writeFile(config, '[mcp_servers.facta]\nurl = "https://made-up.example"\n');
    expect(await planCodexRemoval(config, owns)).toEqual({ state: "foreign", script: null });
  });

  it("asks the user when a header cannot express the removal", async () => {
    const before = `mcp_servers = { facta = { command = "n", args = [${JSON.stringify(layout.entry)}] } }\n`;
    await writeFile(config, before);
    expect(await planCodexRemoval(config, owns)).toMatchObject({ state: "manual" });
    await expect(removeCodex(config, owns)).rejects.toThrow(AgentFileError);
    expect(await read(config)).toBe(before);
  });

  it("refuses a file that is not TOML", async () => {
    await writeFile(config, "[[[");
    await expect(planCodexRemoval(config, owns)).rejects.toThrow(AgentFileError);
    expect(await read(config)).toBe("[[[");
  });
});
