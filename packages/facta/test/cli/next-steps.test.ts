import { describe, expect, it } from "vitest";
import { nextSteps } from "../../src/cli/next-steps.ts";

const RESTART = "Facta is set up. Restart any open agent sessions so they load it.";
/** The path is built with `node:path`, so only Windows runs show `\` throughout. */
const slashes = (text: string): string => text.replaceAll("\\", "/");

describe("what init says to do next", () => {
  // The path is built with `node:path`, so a Windows run would quote and separate it differently.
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

  const windowsCommand = (home: string): string | undefined =>
    nextSteps({ home, platform: "win32", agentsChanged: false }).split("\n")[1];

  // cmd.exe and PowerShell both run a bare path, and only cmd.exe runs one that starts with a quote.
  it("prints a plain path as it is on Windows, naming the .cmd launcher", () => {
    expect(windowsCommand("C:\\Users\\ada\\.facta")).toBe("To check on it: C:\\Users\\ada\\.facta\\current\\bin\\facta.cmd status");
    expect(windowsCommand("C:\\Users\\RUNNER~1\\h")).toBe("To check on it: C:\\Users\\RUNNER~1\\h\\current\\bin\\facta.cmd status");
  });

  it("does not quote for letters of any script on Windows", () => {
    for (const name of ["Jos\u00e9", "Jose\u0301", "\u592a\u90ce"]) {
      expect(windowsCommand(`C:\\Users\\${name}\\.facta`)).toBe(`To check on it: C:\\Users\\${name}\\.facta\\current\\bin\\facta.cmd status`);
    }
  });

  it.each(["Ada Byron", "a,b", "a=b"])("goes through cmd /c for a Windows path with %s", (name) => {
    expect(windowsCommand(`C:\\Users\\${name}\\.facta`)).toBe(
      `To check on it: cmd /c "C:\\Users\\${name}\\.facta\\current\\bin\\facta.cmd" status`,
    );
  });
});
