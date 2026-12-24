import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextSteps } from "../../src/cli/next-steps.ts";

/* How the install E2E runs the command `init` ends with: from init's own output, through a shell. */

interface Shell {
  program: string;
  args: string[];
  verbatim: boolean;
}

interface Line {
  shell: "PowerShell" | "cmd.exe" | null;
  command: string;
}

interface PrintedCommand {
  printedCommands(stdout: string): Line[];
  shellsFor(line: Line, platform: NodeJS.Platform): Shell[];
  runPrinted(lines: Line[], options: object): Promise<{ code: number | null; stdout: string }[]>;
}

const E2E = join(dirname(fileURLToPath(import.meta.url)), "../e2e");
const { printedCommands, runPrinted, shellsFor } = (await import(pathToFileURL(join(E2E, "printed-command.mjs")).href)) as PrintedCommand;

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "f-printed-"));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const decoded = (shell: Shell | undefined): string => Buffer.from(shell?.args.at(-1) ?? "", "base64").toString("utf16le");

describe("the command init ends with, in the E2E", () => {
  const windows = (home: string): string => `✓ service\r\n${nextSteps({ home, platform: "win32", agentsChanged: true }).replaceAll("\n", "\r\n")}\r\n`;

  it("is taken from the output, one line for any shell", () => {
    expect(printedCommands(windows("C:\\h"))).toEqual([{ shell: null, command: "C:\\h\\current\\bin\\facta.cmd status" }]);
  });

  it("is taken from the output, one line for each Windows shell", () => {
    expect(printedCommands(windows("C:\\a b"))).toEqual([
      { shell: "PowerShell", command: "& 'C:\\a b\\current\\bin\\facta.cmd' status" },
      { shell: "cmd.exe", command: '"C:\\a b\\current\\bin\\facta.cmd" status' },
    ]);
  });

  it("is missing when init printed none, or only half of it", () => {
    expect(() => printedCommands("✓ service\n")).toThrow("init printed no command");
    expect(() => printedCommands("To check on it, in PowerShell: & 'x' status\n")).toThrow("no line for cmd.exe");
  });

  it("runs an unquoted line in both Windows shells, unchanged", () => {
    const [cmd, powershell] = shellsFor({ shell: null, command: "C:\\h\\facta.cmd status" }, "win32");
    expect(cmd?.args).toEqual(["/d", "/s", "/c", '"C:\\h\\facta.cmd status"']);
    expect(cmd?.verbatim).toBe(true);
    expect(powershell?.program).toBe("powershell.exe");
    expect(decoded(powershell)).toBe("C:\\h\\facta.cmd status");
  });

  it("runs a line made for one shell in that shell only", () => {
    const powershell = shellsFor({ shell: "PowerShell", command: "& 'C:\\a b\\f.cmd' status" }, "win32");
    expect(powershell.map((shell) => shell.program)).toEqual(["powershell.exe"]);
    expect(decoded(powershell[0])).toBe("& 'C:\\a b\\f.cmd' status");
    const cmd = shellsFor({ shell: "cmd.exe", command: '"C:\\a b\\f.cmd" status' }, "win32");
    expect(cmd.map((shell) => shell.args)).toEqual([["/d", "/s", "/c", '""C:\\a b\\f.cmd" status"']]);
  });

  // The POSIX shell only. On the Windows runner e2e.yml runs cmd.exe and PowerShell.
  it.runIf(process.platform !== "win32")("really runs, with a space and a quote in the path", async () => {
    const home = join(scratch, "Ada's home");
    await mkdir(join(home, "current", "bin"), { recursive: true });
    const launcher = join(home, "current", "bin", "facta");
    await writeFile(launcher, '#!/bin/sh\necho "made up: $1"\n');
    await chmod(launcher, 0o755);
    const printed = printedCommands(nextSteps({ home, platform: process.platform, agentsChanged: false }));
    const results = await runPrinted(printed, { cwd: scratch, env: process.env, quiet: true });
    expect(results).toMatchObject([{ code: 0, stdout: "made up: status\n" }]);
  });
});
