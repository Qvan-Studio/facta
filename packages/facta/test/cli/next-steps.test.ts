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

  it("names the .cmd launcher on Windows", () => {
    const text = nextSteps({ home: "C:\\Users\\ada\\.facta", platform: "win32", agentsChanged: false });
    expect(slashes(text)).toMatch(/current\/bin\/facta\.cmd"? status$/);
  });
});
