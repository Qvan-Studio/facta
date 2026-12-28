import { describe, expect, it } from "vitest";
import { createServiceManager, type ServiceManager } from "../../../src/cli/service/index.ts";
import { renderSystemd } from "../../../src/cli/service/render-systemd.ts";
import { renderTaskXml } from "../../../src/cli/service/render-task-xml.ts";
import { serviceSpec } from "../../../src/cli/service/spec.ts";
import { fail, fakeSystem, ok, type FakeSystem } from "./fakes.ts";

const SCHTASKS = "C:\\Windows\\System32\\schtasks.exe";

/* A registration that fails leaves no trace that would count as an installed service. */

interface Case {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly userHome: string;
  /** Makes the fake answer as a manager that knows nothing of Facta. */
  readonly fresh: (system: FakeSystem) => void;
  /** Each command that can fail while a definition is registered. */
  readonly registering: readonly string[];
  /** An older definition of this home, registered. */
  readonly older: (system: FakeSystem, file: string) => void;
}

const UNIT = "systemctl --user";
const QUERY = `${SCHTASKS} /Query /TN`;
const WINDOWS_HOME = "C:\\Users\\alex\\.facta";
const WINDOWS_TASK = renderTaskXml(serviceSpec("win32", { home: WINDOWS_HOME, logsDir: `${WINDOWS_HOME}\\logs` }), "DESKTOP\\alex");

const CASES: readonly Case[] = [
  {
    platform: "darwin",
    home: "/Users/alex/.facta",
    userHome: "/Users/alex",
    fresh: (system) => system.answers.push(["launchctl print gui/501/", fail(113)]),
    registering: ["launchctl bootstrap"],
    older: (system, file) => system.put(file, "<key>FACTA_HOME</key><string>/Users/alex/.facta</string>"),
  },
  {
    platform: "linux",
    home: "/home/alex/.facta",
    userHome: "/home/alex",
    fresh: (system) => system.answers.push([`${UNIT} cat`, fail(1)]),
    registering: [`${UNIT} daemon-reload`, `${UNIT} enable`],
    older: (system, file) => system.put(file, 'Environment="FACTA_HOME=/home/alex/.facta"\n'),
  },
  {
    platform: "win32",
    home: WINDOWS_HOME,
    userHome: "C:\\Users\\alex",
    fresh: (system) => system.answers.push([QUERY, fail(1)]),
    registering: [`${SCHTASKS} /Create`],
    older: (system, file) => {
      system.put(file, "made up older definition");
      system.answers.push([QUERY, ok(WINDOWS_TASK)]);
    },
  },
];

function setup({ platform, home, userHome }: Case) {
  const system = fakeSystem({ home, userHome });
  const manager = createServiceManager(platform, system.deps) as ServiceManager;
  const paths = { home, logsDir: `${home}/logs` };
  return { system, manager, spec: serviceSpec(platform, paths), file: manager.definitionPath() };
}

/** The first run of a command starting with `prefix` fails; later ones answer as before. */
function failOnce(system: FakeSystem, prefix: string, times = 1): void {
  let left = times;
  system.answers.unshift([prefix, fail(5, "made-up failure")]);
  const entry = system.answers[0] as FakeSystem["answers"][number];
  const exec = system.deps.exec;
  Object.assign(system.deps, {
    exec: (async (program, args) => {
      const result = await exec(program, args);
      if (result === entry[1] && --left === 0) system.answers.splice(system.answers.indexOf(entry), 1);
      return result;
    }) satisfies typeof exec,
  });
}

/** launchd retries `bootstrap` 20 times before it gives up. */
const attempts = (command: string): number => (command === "launchctl bootstrap" ? 20 : 1);

describe.each(CASES)("a failed registration on $platform", (made) => {
  it.each(made.registering)("removes a new definition when %s fails", async (command) => {
    const { system, spec, file } = setup(made);
    made.fresh(system);
    failOnce(system, command, attempts(command));
    const manager = createServiceManager(made.platform, system.deps) as ServiceManager;
    await expect(manager.install(spec)).rejects.toThrow("made-up failure");
    expect(system.files.has(file)).toBe(false);
    expect(await manager.state()).toBe("not-installed");
    expect(await manager.registration()).toBe("none");
  });

  it.each(made.registering)("puts the old definition back when %s fails, and registers the next time", async (command) => {
    const { system, spec, file } = setup(made);
    made.older(system, file);
    const before = system.read(file);
    failOnce(system, command, attempts(command));
    const manager = createServiceManager(made.platform, system.deps) as ServiceManager;
    await expect(manager.install(spec)).rejects.toThrow("made-up failure");
    expect(system.read(file)).toBe(before);
    system.calls.length = 0;
    expect((await manager.install(spec)).changed).toBe(true);
    for (const registering of made.registering) expect(system.calls.some((call) => call.startsWith(registering))).toBe(true);
    expect(await manager.isCurrent(spec)).toBe(true);
  });
});

describe("undoing what was partly registered", () => {
  const [mac, linux, windows] = CASES as [Case, Case, Case];

  it("boots out a job that a failed first bootstrap may have left", async () => {
    const { system, spec } = setup(mac);
    mac.fresh(system);
    system.answers.push(["launchctl bootstrap", fail(5)]);
    await expect((createServiceManager("darwin", system.deps) as ServiceManager).install(spec)).rejects.toThrow();
    expect(system.calls.at(-1)).toBe("launchctl bootout gui/501/io.github.qvan-studio.facta");
  });

  it("disables a unit that a failed first enable may have left, and reloads", async () => {
    const { system, manager, spec } = setup(linux);
    linux.fresh(system);
    system.answers.push([`${UNIT} enable`, fail(1)]);
    await expect(manager.install(spec)).rejects.toThrow();
    expect(system.calls.slice(-2)).toEqual([`${UNIT} disable facta.service`, `${UNIT} daemon-reload`]);
  });

  it("deletes a task that a killed first create may have left", async () => {
    const { system, manager, spec } = setup(windows);
    windows.fresh(system);
    system.answers.push([`${SCHTASKS} /Create`, fail(null)]);
    await expect(manager.install(spec)).rejects.toThrow();
    expect(system.calls.at(-1)).toBe(`${SCHTASKS} /Delete /TN \\Facta-alex-4135aa9d /F`);
  });

  it("loads the old job again when the changed one does not bootstrap", async () => {
    const { system, spec, file } = setup(mac);
    mac.older(system, file);
    let loaded = true;
    const exec = system.deps.exec;
    const manager = createServiceManager("darwin", {
      ...system.deps,
      exec: async (program, args) => {
        const result = await exec(program, args);
        if (args[0] === "print" && args[1]?.endsWith("facta")) return loaded ? result : fail(113);
        if (args[0] === "bootout") loaded = false;
        if (args[0] !== "bootstrap") return result;
        // Only the old definition loads.
        loaded = !system.read(file)?.includes("<plist");
        return loaded ? result : fail(5);
      },
    }) as ServiceManager;
    await expect(manager.install(spec)).rejects.toThrow();
    expect(loaded).toBe(true);
  });
});

describe("the registration of this home's definition", () => {
  it.each(CASES)("is idle or loaded on $platform", async (made) => {
    const { system, manager, spec, file } = setup(made);
    if (made.platform === "win32") made.fresh(system);
    expect(await manager.registration()).toBe("none");
    // On Windows the task is asked for: it can be there without its file.
    if (made.platform !== "win32") expect(system.calls).toEqual([]);
    system.answers.length = 0;
    system.put(file, made.platform === "linux" ? renderSystemd(spec) : "made up");
    if (made.platform === "darwin") system.put(file, "<key>FACTA_HOME</key><string>/Users/alex/.facta</string>");
    if (made.platform === "win32") system.answers.push([QUERY, ok(WINDOWS_TASK)]);
    expect(await manager.registration()).toBe("loaded");
    system.answers.length = 0;
    system.answers.push(["launchctl print gui/501/", fail(113)], [`${UNIT} is-`, fail(1)], [QUERY, fail(1)]);
    expect(await manager.registration()).toBe("idle");
  });

  it.each(CASES)("is unreachable on $platform when the manager does not answer", async (made) => {
    const { system, manager, file } = setup(made);
    system.put(file, made.platform === "linux" ? 'Environment="FACTA_HOME=/home/alex/.facta"\n' : "made up");
    if (made.platform === "darwin") system.put(file, "<key>FACTA_HOME</key><string>/Users/alex/.facta</string>");
    system.answers.push(["launchctl print", fail(125)], [UNIT, fail(1)], [QUERY, fail(null)]);
    expect(await manager.registration()).toBe("unreachable");
    expect(system.files.has(file)).toBe(true);
  });
});
