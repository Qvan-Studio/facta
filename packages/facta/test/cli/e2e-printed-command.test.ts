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

interface PrintedCommand {
  printedCommand(stdout: string): string;
  shellsFor(command: string, platform: NodeJS.Platform): Shell[];
  runPrinted(command: string, options: object): Promise<{ code: number | null; stdout: string }[]>;
}

const E2E = join(dirname(fileURLToPath(import.meta.url)), "../e2e");
const { printedCommand, runPrinted, shellsFor } = (await import(pathToFileURL(join(E2E, "printed-command.mjs")).href)) as PrintedCommand;

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "f-printed-"));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("the command init ends with, in the E2E", () => {
  it("is taken from the output", () => {
    const out = "✓ service\r\n\r\nFacta is set up.\r\nTo check on it: cmd /c \"C:\\a b\\facta.cmd\" status\r\n";
    expect(printedCommand(out)).toBe('cmd /c "C:\\a b\\facta.cmd" status');
  });

  it("is missing when init printed none", () => {
    expect(() => printedCommand("✓ service\n")).toThrow("init printed no command");
  });

  it("runs in the shells a Windows user has, unchanged", () => {
    const [cmd, powershell] = shellsFor('cmd /c "C:\\a b\\facta.cmd" status', "win32");
    expect(cmd?.args).toEqual(["/d", "/s", "/c", '"cmd /c "C:\\a b\\facta.cmd" status"']);
    expect(cmd?.verbatim).toBe(true);
    expect(powershell?.program).toBe("powershell.exe");
    const encoded = powershell?.args.at(-1) ?? "";
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe('cmd /c "C:\\a b\\facta.cmd" status');
  });

  // The POSIX shell only: cmd.exe and PowerShell run on the Windows runner, in e2e.yml.
  it.runIf(process.platform !== "win32")("really runs, with a space and a quote in the path", async () => {
    const home = join(scratch, "Ada's home");
    await mkdir(join(home, "current", "bin"), { recursive: true });
    const launcher = join(home, "current", "bin", "facta");
    await writeFile(launcher, '#!/bin/sh\necho "made up: $1"\n');
    await chmod(launcher, 0o755);
    const printed = printedCommand(nextSteps({ home, platform: process.platform, agentsChanged: false }));
    const results = await runPrinted(printed, { cwd: scratch, env: process.env, quiet: true });
    expect(results).toMatchObject([{ code: 0, stdout: "made up: status\n" }]);
  });
});
