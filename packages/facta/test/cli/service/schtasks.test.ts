import { win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { createServiceManager, type ServiceManager } from "../../../src/cli/service/index.ts";
import { renderTaskXml } from "../../../src/cli/service/render-task-xml.ts";
import { serviceSpec } from "../../../src/cli/service/spec.ts";
import { fail, fakeSystem, ok } from "./fakes.ts";

const SCHTASKS = "C:\\Windows\\System32\\schtasks.exe";

const HOME = "C:\\Users\\alex\\.facta";
const FILE = win32.join(HOME, "service", "facta-task.xml");
const QUERY = `${SCHTASKS} /Query /TN \\Facta-alex-4135aa9d /XML`;
const CREATE = `${SCHTASKS} /Create /TN \\Facta-alex-4135aa9d /XML ${FILE} /F`;
const LIST = `${SCHTASKS} /Query /FO CSV /NH`;
const RUN = `${SCHTASKS} /Run /TN \\Facta-alex-4135aa9d`;
const spec = serviceSpec("win32", { home: HOME, logsDir: `${HOME}\\logs` });
const xml = renderTaskXml(spec, "DESKTOP\\alex");
const otherXml = renderTaskXml(serviceSpec("win32", { home: "D:\\other", logsDir: "D:\\other\\logs" }), "DESKTOP\\alex");

function setup() {
  const system = fakeSystem({ home: HOME, userHome: "C:\\Users\\alex" });
  const manager = createServiceManager("win32", system.deps);
  if (manager === null) throw new Error("no manager");
  return { system, manager };
}

type System = ReturnType<typeof setup>["system"];
const registered = (system: System, text = xml) => system.answers.push([QUERY, ok(text)]);
const absent = (system: System) => system.answers.push([QUERY, fail(1, "ERROR: The system cannot find the file specified.")]);

describe("the Scheduled Task", () => {
  it("writes the XML as UTF-16LE and registers it the first time", async () => {
    const { system, manager } = setup();
    absent(system);
    expect(await manager.install(spec)).toEqual({ changed: true, started: false });
    const bytes = system.files.get(FILE);
    expect([bytes?.[0], bytes?.[1]]).toEqual([0xff, 0xfe]);
    expect(system.read(FILE)).toBe(xml);
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual([CREATE]);
    expect(manager.definitionPath()).toBe(FILE);
  });

  it("does not register an unchanged, registered task again", async () => {
    const { system, manager } = setup();
    system.put(FILE, xml);
    registered(system);
    expect(await manager.install(spec)).toEqual({ changed: false, started: false });
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual([]);
  });

  it("replaces a changed definition", async () => {
    const { system, manager } = setup();
    system.put(FILE, xml.replace("PT0S", "PT72H"));
    registered(system);
    expect(await manager.install(spec)).toMatchObject({ changed: true });
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual([CREATE]);
  });

  it("runs on start, and restarts by stopping the daemon first", async () => {
    const { system, manager } = setup();
    system.put(FILE, xml);
    registered(system);
    await manager.start();
    await manager.restart();
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual([RUN, "daemon.shutdownAndWait 10000", RUN]);
  });

  it("has a state from the task and the daemon", async () => {
    const { system, manager } = setup();
    system.put(FILE, xml);
    registered(system);
    expect(await manager.state()).toBe("stopped");
    system.daemonAnswers = true;
    expect(await manager.state()).toBe("running");
    system.answers.length = 0;
    absent(system);
    expect(await manager.state()).toBe("not-installed");
    system.answers.length = 0;
    system.answers.push([QUERY, fail(null)]);
    expect(await manager.state()).toBe("unavailable");
    expect(await manager.blocker()).toEqual({ kind: "unavailable" });
  });

  it("changes nothing when this home has no definition and no task", async () => {
    const { system, manager } = setup();
    absent(system);
    expect(await manager.state()).toBe("not-installed");
    await expect(manager.start()).rejects.toThrow("not installed");
    expect(system.calls).toEqual([]);
    expect(await manager.registration()).toBe("none");
    await manager.uninstall();
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual([]);
  });

  // The definition can be deleted by hand while the task stays registered.
  it("counts and deletes its own task without a definition file", async () => {
    const { system, manager } = setup();
    registered(system);
    expect(await manager.registration()).toBe("loaded");
    await manager.uninstall();
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual(["daemon.shutdownAndWait 10000", `${SCHTASKS} /Delete /TN \\Facta-alex-4135aa9d /F`]);
  });

  it("leaves another home's task alone without a definition file", async () => {
    const { system, manager } = setup();
    registered(system, otherXml);
    expect(await manager.registration()).toBe("none");
    await manager.uninstall();
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual([]);
  });

  // A home whose `schtasks` cannot run, and that never had a definition, must still be removable.
  it.each([["cannot run", fail(null)], ["does not answer", fail(1)]])("is not registered without a definition when schtasks %s", async (_, answer) => {
    const { system, manager } = setup();
    system.answers.push([`${SCHTASKS} /Query`, answer]);
    expect(await manager.registration()).toBe("none");
  });

  // So `init` sets the service up again after the file was deleted by hand.
  it("is not installed without the file, and install writes it and replaces the task", async () => {
    const { system, manager } = setup();
    registered(system);
    expect(await manager.blocker()).toBeNull();
    expect(await manager.state()).toBe("not-installed");
    expect(await manager.install(spec)).toEqual({ changed: true, started: false });
    expect(system.read(FILE)).toBe(xml);
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual([CREATE]);
  });

  it("fails when its task without a file cannot be deleted", async () => {
    const { system, manager } = setup();
    registered(system);
    system.answers.push([`${SCHTASKS} /Delete`, fail(1, "made-up failure")]);
    await expect(manager.uninstall()).rejects.toThrow("made-up failure");
    expect(await manager.registration()).toBe("loaded");
  });

  it("leaves a task that runs another home alone", async () => {
    const { system, manager } = setup();
    system.put(FILE, xml);
    registered(system, otherXml);
    expect(await manager.state()).toBe("not-installed");
    expect(await manager.blocker()).toEqual({ kind: "foreign", home: "D:\\other" });
    await expect(manager.install(spec)).rejects.toThrow("D:\\other");
    await expect(manager.restart()).rejects.toThrow("not installed");
    await manager.uninstall();
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual([]);
  });

  // For the user's shell: cmd and PowerShell both take the name, with its backslash, in double quotes.
  it("names the command that removes the task, without running it", () => {
    const { system, manager } = setup();
    expect(manager.removeCommand()).toBe('schtasks /Delete /TN "\\Facta-alex-4135aa9d"');
    expect(system.calls).toEqual([]);
  });

  it("deletes its own task and definition on uninstall", async () => {
    const { system, manager } = setup();
    system.put(FILE, xml);
    registered(system);
    await manager.uninstall();
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual(["daemon.shutdownAndWait 10000", `${SCHTASKS} /Delete /TN \\Facta-alex-4135aa9d /F`]);
    expect(system.files.size).toBe(0);
  });
});

describe("createServiceManager", () => {
  it("has none for another platform", () => {
    expect(createServiceManager("freebsd", setup().system.deps)).toBeNull();
  });
});

describe("the schtasks that is started", () => {
  // Windows searches the current directory before PATH for a bare name.
  it("is the one under SystemRoot, by its full path, for every command", async () => {
    const system = fakeSystem({ home: "C:\\Users\\alex\\.facta", userHome: "C:\\Users\\alex", env: { SystemRoot: "D:\\Win" } });
    const manager = createServiceManager("win32", system.deps) as ServiceManager;
    system.answers.push(["D:\\Win\\System32\\schtasks.exe /Query /TN", fail(1)]);
    await manager.install(serviceSpec("win32", { home: "C:\\Users\\alex\\.facta", logsDir: "C:\\logs" }));
    await manager.start().catch(() => undefined);
    const commands = system.calls.filter((call) => !call.startsWith("daemon."));
    expect(commands.length).toBeGreaterThan(1);
    for (const command of commands) expect(command.startsWith("D:\\Win\\System32\\schtasks.exe /")).toBe(true);
  });
});
