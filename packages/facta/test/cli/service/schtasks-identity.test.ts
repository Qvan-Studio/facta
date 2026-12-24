import { win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { createServiceManager, ServiceRefusedError, type ServiceManager } from "../../../src/cli/service/index.ts";
import { renderTaskXml } from "../../../src/cli/service/render-task-xml.ts";
import { serviceSpec, taskName } from "../../../src/cli/service/spec.ts";
import { fail, fakeSystem, ok, type FakeSystem } from "./fakes.ts";

const SCHTASKS = "C:\\Windows\\System32\\schtasks.exe";

/* Whose the registered task is, and what happens when Windows will not let this account have one. */

const NAME = "\\Facta-alex-4135aa9d";
const QUERY = `${SCHTASKS} /Query /TN ${NAME} /XML`;
const LIST = `${SCHTASKS} /Query /FO CSV /NH`;
const HOME = "C:\\Users\\alex\\.facta";

function setup(home = HOME) {
  const system = fakeSystem({ home, userHome: win32.dirname(home) });
  const manager = createServiceManager("win32", system.deps) as ServiceManager;
  const spec = serviceSpec("win32", { home, logsDir: `${home}\\logs` });
  const file = win32.join(home, "service", "facta-task.xml");
  return { system, manager, spec, file };
}

const xmlFor = (home: string, userId = "DESKTOP\\alex"): string =>
  renderTaskXml(serviceSpec("win32", { home, logsDir: `${home}\\logs` }), userId);

const registered = (system: FakeSystem, text: string): void => void system.answers.push([QUERY, ok(text)]);
const unreadable = (system: FakeSystem): void => void system.answers.push([QUERY, fail(1, "made-up: access is denied")]);

/**
 * The registered XML as Japanese Windows prints it and `exec` decodes it: the two characters of
 * `name` leave the console as the cp932 bytes 91 BE 98 59, and those are read as UTF-8.
 */
function printedOnCp932(xml: string, name: string): string {
  const cp932 = Buffer.from([0x91, 0xbe, 0x98, 0x59]);
  const parts = xml.split(name).map((part) => Buffer.from(part, "utf8"));
  return Buffer.concat(parts.flatMap((part, index) => (index === 0 ? [part] : [cp932, part]))).toString("utf8");
}

describe("the name of the Scheduled Task", () => {
  it("is the user's own, in the root folder", () => {
    expect(taskName("alex")).toBe(NAME);
    expect(taskName("Alex")).toBe("\\Facta-Alex-4135aa9d");
    expect(taskName("jane doe")).toBe("\\Facta-jane_doe-ed37d99b");
  });

  it("differs between users whose names are replaced by the same characters", () => {
    expect(taskName("zoë")).not.toBe(taskName("zoé"));
    expect(taskName("zoë").startsWith("\\Facta-zo_-")).toBe(true);
  });

  it("does not depend on the home", async () => {
    const { system, manager, spec } = setup("D:\\elsewhere\\.facta");
    system.answers.push([QUERY, fail(1)]);
    await manager.install(spec);
    expect(system.calls.at(-1)).toContain(`${SCHTASKS} /Create /TN ${NAME} /XML`);
  });
});

describe("whose the registered task is", () => {
  const japanese = "C:\\Users\\太郎\\.facta";

  it("is this home's when the code page garbled the path", async () => {
    const { system, manager, spec, file } = setup(japanese);
    const printed = printedOnCp932(xmlFor(japanese), "太郎");
    expect(printed).toContain("C:\\Users\\\uFFFD\uFFFD\uFFFDY\\.facta");
    system.put(file, xmlFor(japanese));
    registered(system, printed);
    expect(await manager.state()).toBe("stopped");
    expect(await manager.blocker()).toBeNull();
    expect(await manager.install(spec)).toEqual({ changed: false, started: false });
  });

  it("is another's, without a name, when that other home was garbled", async () => {
    const { system, manager } = setup();
    registered(system, printedOnCp932(xmlFor(japanese), "太郎"));
    expect(await manager.blocker()).toEqual({ kind: "foreign", home: null });
  });

  it("tells apart homes that differ only outside ASCII", async () => {
    const { system, manager, spec, file } = setup("D:\\é\\.facta");
    system.put(file, xmlFor("D:\\é\\.facta"));
    registered(system, xmlFor("D:\\è\\.facta"));
    expect(await manager.state()).toBe("not-installed");
    expect(await manager.blocker()).toEqual({ kind: "foreign", home: "D:\\è\\.facta" });
    await expect(manager.install(spec)).rejects.toThrow("D:\\è\\.facta");
  });

  it("ignores the case of the home, as Windows does", async () => {
    const { system, manager, file } = setup();
    system.put(file, xmlFor(HOME));
    registered(system, xmlFor("c:\\users\\ALEX\\.facta"));
    expect(await manager.state()).toBe("stopped");
  });

  it("is another's without the marker, even when its command is this home's launcher", async () => {
    const { system, manager, file } = setup();
    system.put(file, xmlFor(HOME));
    registered(system, xmlFor(HOME).replace(/ \[facta-home-sha256=[0-9a-f]{64}\]/, ""));
    expect(await manager.state()).toBe("not-installed");
    expect(await manager.blocker()).toEqual({ kind: "foreign", home: null });
    await manager.uninstall();
    expect(system.calls.some((call) => call.includes("/Delete"))).toBe(false);
  });
});

describe("a query that fails", () => {
  const listed = `"\\Other\\Thing","N/A","Ready"\r\n"${NAME}","N/A","Ready"\r\n`;

  it("is another's task when the list still names it", async () => {
    const { system, manager, spec } = setup();
    unreadable(system);
    system.answers.push([LIST, ok(listed)]);
    expect(await manager.blocker()).toEqual({ kind: "foreign", home: null });
    await expect(manager.install(spec)).rejects.toThrow("another home");
    expect(system.calls.some((call) => call.includes("/Create"))).toBe(false);
  });

  it("is no task when the list does not name it", async () => {
    const { system, manager, file } = setup();
    system.put(file, xmlFor(HOME));
    unreadable(system);
    system.answers.push([LIST, ok('"\\Other\\Thing","N/A","Ready"\r\n')]);
    expect(await manager.state()).toBe("not-installed");
    expect(await manager.registration()).toBe("idle");
  });

  it("is unknown when the tasks cannot be listed either, so the definition stays", async () => {
    const { system, manager, spec, file } = setup();
    system.put(file, xmlFor(HOME));
    unreadable(system);
    system.answers.push([LIST, fail(1)]);
    expect(await manager.state()).toBe("unavailable");
    expect(await manager.registration()).toBe("unreachable");
    // Not a blocker: `/Create` is what tells whether this account may have the task.
    expect(await manager.blocker()).toBeNull();
    await manager.install(spec);
    expect(system.calls.at(-1)).toContain("/Create");
  });
});

describe("a task that Windows refuses to create", () => {
  async function refused(stderr: string) {
    const made = setup();
    made.system.answers.push([QUERY, fail(1)], [`${SCHTASKS} /Create`, fail(1, stderr)]);
    const error = await made.manager.install(made.spec).catch((thrown: unknown) => thrown);
    return { ...made, error: error as Error };
  }

  it("is reported as one this account cannot have, and nothing is deleted or left behind", async () => {
    const { system, error, file } = await refused("ERROR: Access is denied.\r\n");
    expect(error).toBeInstanceOf(ServiceRefusedError);
    expect(error.message).toBe(`Task Scheduler refused ${NAME} (ERROR: Access is denied.)`);
    expect(system.files.has(file)).toBe(false);
    expect(system.calls.some((call) => call.includes("/Delete"))).toBe(false);
  });

  it("does not print a message the code page garbled", async () => {
    const { error } = await refused("\uFFFD\uFFFDY\r\n");
    expect(error.message).toBe(`Task Scheduler refused ${NAME} (exit code 1)`);
  });
});
