import { describe, expect, it } from "vitest";
import { nextSteps } from "../../src/cli/next-steps.ts";

const RESTART = "Facta is set up. Restart any open agent sessions so they load it.";

describe("what init says to do next", () => {
  // `installLayout` joins with this machine's `node:path`: on Windows a POSIX path would hold `\`.
  it.runIf(process.platform !== "win32")("asks for a restart of open sessions when an agent was set up", () => {
    const text = nextSteps({ home: "/home/ada/.facta", platform: "linux", agentsChanged: true });
    expect(text).toBe(`\n${RESTART}\nTo check on it: /home/ada/.facta/current/bin/facta status`);
  });

  it("gives only the command when no agent changed", () => {
    const text = nextSteps({ home: "/home/ada/.facta", platform: "linux", agentsChanged: false });
    expect(text).not.toContain(RESTART);
    expect(text.split("\n")).toEqual(["", expect.stringMatching(/^To check on it: .*facta'? status$/) as string]);
  });

  it.runIf(process.platform !== "win32")("quotes a home with a space", () => {
    const text = nextSteps({ home: "/Users/ada/my facta", platform: "darwin", agentsChanged: false });
    expect(text).toBe("\nTo check on it: '/Users/ada/my facta/current/bin/facta' status");
  });

  const windowsLines = (home: string): string[] =>
    nextSteps({ home, platform: "win32", agentsChanged: false }).split("\n").slice(1);
  const launcherIn = (name: string): string => `C:\\Users\\${name}\\.facta\\current\\bin\\facta.cmd`;

  // cmd.exe and PowerShell both run a bare path.
  it("prints a plain path as it is on Windows, naming the .cmd launcher", () => {
    expect(windowsLines("C:\\Users\\ada\\.facta")).toEqual([`To check on it: ${launcherIn("ada")} status`]);
    expect(windowsLines("C:\\Users\\RUNNER~1\\.facta")).toEqual([`To check on it: ${launcherIn("RUNNER~1")} status`]);
  });

  it("does not quote for letters of any script on Windows", () => {
    for (const name of ["Jos\u00e9", "Jose\u0301", "\u592a\u90ce"]) {
      expect(windowsLines(`C:\\Users\\${name}\\.facta`)).toEqual([`To check on it: ${launcherIn(name)} status`]);
    }
  });

  it.each(["Ada Byron", "a,b", "a=b", "R&D (new)", "R&D", "Jos\u00e9 B"])("prints a line for each Windows shell for %s", (name) => {
    expect(windowsLines(`C:\\Users\\${name}\\.facta`)).toEqual([
      `To check on it, in PowerShell: & '${launcherIn(name)}' status`,
      `                   in cmd.exe: "${launcherIn(name)}" status`,
    ]);
  });

  // PowerShell reads the typographic single quotes as `'` too.
  it.each(["'", "\u2018", "\u2019", "\u201a", "\u201b"])("doubles the quote %s for PowerShell only", (quote) => {
    expect(windowsLines(`C:\\Users\\O${quote}Hara\\.facta`)).toEqual([
      `To check on it, in PowerShell: & '${launcherIn(`O${quote}${quote}Hara`)}' status`,
      `                   in cmd.exe: "${launcherIn(`O${quote}Hara`)}" status`,
    ]);
  });
});
