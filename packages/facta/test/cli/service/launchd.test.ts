import { describe, expect, it } from "vitest";
import { createServiceManager } from "../../../src/cli/service/index.ts";
import { serviceSpec } from "../../../src/cli/service/spec.ts";
import { fail, fakeSystem, ok } from "./fakes.ts";

const HOME = "/Users/alex/.facta";
const FILE = "/Users/alex/Library/LaunchAgents/io.github.qvan-studio.facta.plist";
const PRINT = "launchctl print gui/501/io.github.qvan-studio.facta";
const DOMAIN = "launchctl print gui/501";
const BOOTSTRAP = `launchctl bootstrap gui/501 ${FILE}`;
const BOOTOUT = "launchctl bootout gui/501/io.github.qvan-studio.facta";
const KICKSTART = "launchctl kickstart gui/501/io.github.qvan-studio.facta";
const RESTART = "launchctl kickstart -k gui/501/io.github.qvan-studio.facta";

const spec = serviceSpec("darwin", { home: HOME, logsDir: `${HOME}/logs` });
const otherSpec = serviceSpec("darwin", { home: "/Users/alex/other", logsDir: "/Users/alex/other/logs" });

function setup() {
  const system = fakeSystem({ home: HOME, userHome: "/Users/alex" });
  const manager = createServiceManager("darwin", system.deps);
  if (manager === null) throw new Error("no manager");
  return { system, manager };
}

/** The job is not loaded: `print` of the service fails, of the domain succeeds. */
const notLoaded = (system: ReturnType<typeof setup>["system"]) => system.answers.push([PRINT, fail(113)]);

describe("the LaunchAgent", () => {
  it("names the command that removes the job, without running it", () => {
    const { system, manager } = setup();
    expect(manager.removeCommand()).toBe("launchctl bootout gui/501/io.github.qvan-studio.facta");
    expect(system.calls).toEqual([]);
  });

  it("writes the plist and bootstraps it the first time", async () => {
    const { system, manager } = setup();
    notLoaded(system);
    expect(await manager.install(spec)).toEqual({ changed: true, started: true });
    expect(system.read(FILE)).toContain("<string>/Users/alex/.facta</string>");
    expect(system.calls.filter((call) => call !== PRINT && call !== DOMAIN)).toEqual([BOOTSTRAP]);
    expect(manager.definitionPath()).toBe(FILE);
  });

  it("leaves an unchanged, loaded definition untouched", async () => {
    const { system, manager } = setup();
    notLoaded(system);
    await manager.install(spec);
    system.answers.length = 0;
    system.calls.length = 0;
    const before = system.files.get(FILE);
    expect(await manager.install(spec)).toEqual({ changed: false, started: false });
    expect(system.calls.filter((call) => call !== PRINT)).toEqual([]);
    expect(system.files.get(FILE)).toBe(before);
    expect(await manager.isCurrent(spec)).toBe(true);
  });

  it("boots the old one out before it bootstraps a changed one", async () => {
    const { system, manager } = setup();
    system.put(FILE, "<key>FACTA_HOME</key>\n<string>/Users/alex/.facta</string>");
    expect(await manager.isCurrent(spec)).toBe(false);
    expect(await manager.install(spec)).toEqual({ changed: true, started: true });
    expect(system.calls.filter((call) => call !== PRINT)).toEqual([BOOTOUT, BOOTSTRAP]);
  });

  it("tries bootstrap again while the old job is still going away", async () => {
    const { system, manager } = setup();
    notLoaded(system);
    let attempts = 0;
    const exec = system.deps.exec;
    const flaky = createServiceManager("darwin", {
      ...system.deps,
      exec: (program, args) => (args[0] === "bootstrap" && ++attempts < 3 ? Promise.resolve(fail(5)) : exec(program, args)),
    });
    await flaky?.install(spec);
    expect(attempts).toBe(3);
    expect(await manager.isCurrent(spec)).toBe(true);
  });

  it("says why when it cannot bootstrap", async () => {
    const { system, manager } = setup();
    notLoaded(system);
    system.answers.push([BOOTSTRAP, fail(5, "Bootstrap failed: 5: Input/output error\n")]);
    await expect(manager.install(spec)).rejects.toThrow("Input/output error");
  });

  it("starts with kickstart and restarts with kickstart -k", async () => {
    const { system, manager } = setup();
    system.put(FILE, "<key>FACTA_HOME</key><string>/Users/alex/.facta</string>");
    await manager.start();
    await manager.restart();
    expect(system.calls).toEqual([KICKSTART, RESTART]);
  });

  it("bootstraps a job that is not loaded before it starts it", async () => {
    const { system, manager } = setup();
    system.put(FILE, "<key>FACTA_HOME</key><string>/Users/alex/.facta</string>");
    let first = true;
    const exec = system.deps.exec;
    const stopped = createServiceManager("darwin", {
      ...system.deps,
      exec: (program, args) => {
        const run = exec(program, args);
        if (args[0] !== "kickstart" || !first) return run;
        first = false;
        return Promise.resolve(fail(113));
      },
    });
    await stopped?.start();
    expect(system.calls).toEqual([KICKSTART, BOOTSTRAP, KICKSTART]);
    expect(manager.kind).toBe("launchd");
  });

  it("is running only when loaded and the daemon answers", async () => {
    const { system, manager } = setup();
    notLoaded(system);
    await manager.install(spec);
    expect(await manager.state()).toBe("stopped");
    system.answers.length = 0;
    expect(await manager.state()).toBe("stopped");
    system.daemonAnswers = true;
    expect(await manager.state()).toBe("running");
  });

  it("is unavailable without a GUI session", async () => {
    const { system, manager } = setup();
    system.answers.push([DOMAIN, fail(125)]);
    expect(await manager.blocker()).toEqual({ kind: "unavailable" });
    system.put(FILE, "<key>FACTA_HOME</key><string>/Users/alex/.facta</string>");
    expect(await manager.state()).toBe("unavailable");
  });

  it("runs no command for a missing definition or another home's", async () => {
    const { system, manager } = setup();
    expect(await manager.state()).toBe("not-installed");
    system.put(FILE, "<key>FACTA_HOME</key><string>/Users/alex/other</string>");
    expect(await manager.state()).toBe("not-installed");
    expect(await manager.blocker()).toEqual({ kind: "foreign", home: "/Users/alex/other" });
    expect(await manager.isCurrent(otherSpec)).toBe(false);
    await manager.uninstall();
    await manager.stop();
    await expect(manager.start()).rejects.toThrow("not installed");
    await expect(manager.restart()).rejects.toThrow("not installed");
    await expect(manager.install(spec)).rejects.toThrow("/Users/alex/other");
    expect(system.calls).toEqual([]);
    expect(system.read(FILE)).toContain("/Users/alex/other");
  });

  // launchd's domain does not follow HOME: a job loaded with no file here belongs to someone else.
  it("never replaces a loaded job whose definition it cannot see", async () => {
    const { system, manager } = setup();
    expect(await manager.blocker()).toEqual({ kind: "foreign", home: null });
    await expect(manager.install(spec)).rejects.toThrow("another home");
    expect(system.calls.filter((call) => call.startsWith(BOOTOUT) || call.startsWith(BOOTSTRAP))).toEqual([]);
    expect(system.files.size).toBe(0);
  });

  it("boots out and removes its own on uninstall", async () => {
    const { system, manager } = setup();
    system.put(FILE, "<key>FACTA_HOME</key><string>/Users/alex/.facta</string>");
    system.answers.push([PRINT, ok()]);
    await manager.uninstall();
    expect(system.calls).toEqual([PRINT, BOOTOUT]);
    expect(system.files.size).toBe(0);
  });
});
