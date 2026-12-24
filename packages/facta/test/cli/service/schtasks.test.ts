import { win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { createServiceManager } from "../../../src/cli/service/index.ts";
import { renderTaskXml } from "../../../src/cli/service/render-task-xml.ts";
import { serviceSpec } from "../../../src/cli/service/spec.ts";
import { fail, fakeSystem, ok } from "./fakes.ts";

const HOME = "C:\\Users\\alex\\.facta";
const FILE = win32.join(HOME, "service", "facta-task.xml");
const QUERY = "schtasks /Query /TN \\Facta-alex-4135aa9d /XML";
const CREATE = `schtasks /Create /TN \\Facta-alex-4135aa9d /XML ${FILE} /F`;
const LIST = "schtasks /Query /FO CSV /NH";
const RUN = "schtasks /Run /TN \\Facta-alex-4135aa9d";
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

  it("runs no command when this home has no definition", async () => {
    const { system, manager } = setup();
    expect(await manager.state()).toBe("not-installed");
    await manager.uninstall();
    await expect(manager.start()).rejects.toThrow("not installed");
    expect(system.calls).toEqual([]);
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

  it("deletes its own task and definition on uninstall", async () => {
    const { system, manager } = setup();
    system.put(FILE, xml);
    registered(system);
    await manager.uninstall();
    expect(system.calls.filter((call) => call !== QUERY && call !== LIST)).toEqual(["daemon.shutdownAndWait 10000", "schtasks /Delete /TN \\Facta-alex-4135aa9d /F"]);
    expect(system.files.size).toBe(0);
  });
});

describe("createServiceManager", () => {
  it("has none for another platform", () => {
    expect(createServiceManager("freebsd", setup().system.deps)).toBeNull();
  });
});
