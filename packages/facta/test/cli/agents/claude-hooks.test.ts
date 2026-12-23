import { lstat, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyHooks,
  claudeCodeHookSupport,
  claudeVersion,
  MIN_CLAUDE_CODE_VERSION,
  planHooks,
  readClaudeVersion,
} from "../../../src/cli/agents/claude-code.ts";
import { AgentFileError } from "../../../src/cli/agents/json-file.ts";
import type { Exec } from "../../../src/cli/exec.ts";
import { renderClaudeCodeHooks } from "../../../src/hook/settings-template.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const NODE = "/opt/homebrew/bin/node";
const ENTRY = "/Users/alex/.facta/current/node_modules/@qvan-studio/facta/bin/facta.js";

const wanted = (includeStop: boolean) => renderClaudeCodeHooks({ program: NODE, prefixArgs: [ENTRY], includeStop }).hooks;
const handler = (command: string, ...args: string[]) => ({ type: "command", command, args });
const group = (...hooks: object[]) => ({ hooks });
const userHook = group({ type: "command", command: "echo mine" });
const asText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

describe("claudeCodeHookSupport", () => {
  it.each([
    ["2.1.139", "supported"],
    ["2.1.355 (Claude Code)", "supported"],
    ["2.2.0", "supported"],
    ["3.0.0", "supported"],
    ["2.1.99", "too_old"],
    ["2.1.138", "too_old"],
    ["2.0.200", "too_old"],
    ["1.9.999", "too_old"],
    ["claude 2.1.355", "unknown"],
    ["2.1", "unknown"],
    ["", "unknown"],
    [null, "unknown"],
  ])("reads %j as %s", (output, support) => {
    expect(claudeCodeHookSupport(output)).toBe(support);
  });

  it("names the minimum version and extracts the installed one", () => {
    expect(MIN_CLAUDE_CODE_VERSION).toBe("2.1.139");
    expect(claudeVersion("2.1.357 (Claude Code)\n")).toBe("2.1.357");
    expect(claudeVersion("nope")).toBeNull();
  });

  it("asks the CLI with a 5 second limit, and takes a failure as no answer", async () => {
    const calls: unknown[] = [];
    const answer = (code: number | null): Exec => async (program, args, opts) => {
      calls.push([program, args, opts]);
      return { code, stdout: "2.1.357 (Claude Code)\n", stderr: "" };
    };
    expect(await readClaudeVersion(answer(0), "/bin/claude")).toBe("2.1.357 (Claude Code)\n");
    expect(await readClaudeVersion(answer(1), "/bin/claude")).toBeNull();
    expect(await readClaudeVersion(answer(null), "/bin/claude")).toBeNull();
    expect(calls[0]).toEqual(["/bin/claude", ["--version"], { timeoutMs: 5_000 }]);
  });
});

describe("Claude Code hooks", () => {
  const tempDir = useTempDirs();
  let dir: string;
  let settingsFile: string;
  beforeEach(async () => {
    dir = await tempDir();
    settingsFile = join(dir, "settings.json");
  });

  const options = (includeStop = false) => ({ settingsFile, nodePath: NODE, entry: ENTRY, includeStop });
  const write = (value: unknown): Promise<void> => writeFile(settingsFile, asText(value));
  const read = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(settingsFile, "utf8")) as Record<string, unknown>;

  async function expectSecondRunToChangeNothing(includeStop = false): Promise<void> {
    const before = await readFile(settingsFile, "utf8");
    const inode = (await stat(settingsFile, { bigint: true })).ino;
    expect(await planHooks(options(includeStop))).toBe("present");
    await applyHooks(options(includeStop));
    expect(await readFile(settingsFile, "utf8")).toBe(before);
    expect((await stat(settingsFile, { bigint: true })).ino).toBe(inode);
  }

  it("creates the file, and its directory, when there is none", async () => {
    settingsFile = join(dir, ".claude", "settings.json");
    expect(await planHooks(options())).toBe("change");
    expect(await readdir(dir)).toEqual([]);
    await applyHooks(options());
    expect(await read()).toEqual({ hooks: wanted(false) });
    expect(await readdir(join(dir, ".claude"))).toEqual(["settings.json"]);
    await expectSecondRunToChangeNothing();
  });

  it("appends after the user's hooks and keeps every other key as written", async () => {
    const settings = {
      model: "opus",
      permissions: { allow: ["Bash(git status)"] },
      hooks: {
        SessionStart: [{ matcher: "startup", ...userHook }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "lint" }] }],
      },
      env: { A: "é" },
    };
    await write(settings);
    await applyHooks(options());
    const expected = {
      ...settings,
      hooks: { ...settings.hooks, ...wanted(false), SessionStart: [...settings.hooks.SessionStart, ...wanted(false).SessionStart!] },
    };
    expect(await readFile(settingsFile, "utf8")).toBe(asText(expected));
    expect(await readFile(`${settingsFile}.facta-backup`, "utf8")).toBe(asText(settings));
    await expectSecondRunToChangeNothing();
  });

  it("changes nothing when the user added a hook after Facta's", async () => {
    const hooks = wanted(false);
    await write({ hooks: { ...hooks, SessionStart: [...hooks.SessionStart!, userHook] } });
    await expectSecondRunToChangeNothing();
    expect(await readdir(dir)).toEqual(["settings.json"]);
  });

  it("adds Stop when extraction is on and removes it when off", async () => {
    await applyHooks(options(true));
    expect(await read()).toEqual({ hooks: wanted(true) });
    await expectSecondRunToChangeNothing(true);
    expect(await planHooks(options(false))).toBe("change");
    await applyHooks(options(false));
    expect(await read()).toStrictEqual({ hooks: wanted(false) });
  });

  it.each([
    ["an older home", handler("/usr/bin/node", "/old/home/current/node_modules/@qvan-studio/facta/bin/facta.js", "hook", "prompt")],
    ["a version directory", handler(NODE, "/h/versions/0.0.9/node_modules/@qvan-studio/facta/bin/facta.js", "hook", "prompt")],
    ["Windows paths", handler("C:\\nodejs\\NODE.EXE", "C:\\f\\current\\node_modules\\@qvan-studio\\facta\\bin\\facta.js", "hook", "prompt")],
    ["a duplicate", wanted(false).UserPromptSubmit![0]!.hooks[0]!],
  ])("replaces Facta's handler of %s, wherever it is", async (_name, stale) => {
    const mine = { type: "command", command: "echo mine" };
    await write({ hooks: { ...wanted(false), Notification: [group(stale)], PreCompact: [group(mine, stale)] } });
    await applyHooks(options());
    expect(await read()).toStrictEqual({ hooks: { ...wanted(false), PreCompact: [group(mine)] } });
  });

  it.each([
    ["another program", handler("/usr/bin/bun", ENTRY, "hook", "prompt")],
    ["a global install", handler(NODE, "/usr/lib/node_modules/@qvan-studio/facta/bin/facta.js", "hook", "prompt")],
    ["another script", handler(NODE, "/h/current/other.js", "hook", "prompt")],
    ["another command", handler(NODE, ENTRY, "status")],
    ["a shell string", { type: "command", command: `${NODE} ${ENTRY} hook prompt` }],
  ])("leaves a handler that runs %s", async (_name, other) => {
    await write({ hooks: { Notification: [group(other)] } });
    await applyHooks(options());
    expect(await read()).toEqual({ hooks: { Notification: [group(other)], ...wanted(false) } });
  });

  it("keeps empty and unusual entries that are not Facta's", async () => {
    const hooks = { Notification: [], PreCompact: [{ matcher: "x", hooks: [] }, "odd"], Custom: "odd" };
    await write({ hooks });
    await applyHooks(options());
    expect(await read()).toEqual({ hooks: { ...hooks, ...wanted(false) } });
  });

  it("keeps the user's empty and unusual groups next to the handler it replaces", async () => {
    const odd = [{ matcher: "x", hooks: [] }, "odd"];
    await write({ hooks: { PreCompact: [...odd, group(wanted(false).SessionEnd![0]!.hooks[0]!)] } });
    await applyHooks(options());
    expect(await read()).toEqual({ hooks: { PreCompact: odd, ...wanted(false) } });
  });

  it.each(['{"hooks": {', '{"hooks": []}', '{"hooks": null}', '{"hooks": {"SessionStart": {}}}', "[]"])(
    "aborts on %j without writing or backing up",
    async (content) => {
      await writeFile(settingsFile, content);
      await expect(planHooks(options())).rejects.toThrow(AgentFileError);
      await expect(applyHooks(options())).rejects.toThrow(AgentFileError);
      expect(await readFile(settingsFile, "utf8")).toBe(content);
      expect(await readdir(dir)).toEqual(["settings.json"]);
    },
  );

  it("keeps CRLF line endings", async () => {
    await writeFile(settingsFile, '{\r\n  "model": "opus"\r\n}\r\n');
    await applyHooks(options());
    const text = await readFile(settingsFile, "utf8");
    expect(text.replaceAll("\r\n", "")).not.toContain("\n");
    await expectSecondRunToChangeNothing();
  });

  it.runIf(process.platform !== "win32")("keeps a symlinked settings.json a symlink", async () => {
    const target = join(dir, "dotfile.json");
    await writeFile(target, "{}\n");
    await symlink(target, settingsFile);
    await applyHooks(options());
    expect((await lstat(settingsFile)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ hooks: wanted(false) });
  });
});
