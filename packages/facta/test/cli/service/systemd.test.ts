import { describe, expect, it } from "vitest";
import { createServiceManager, type ServiceManager } from "../../../src/cli/service/index.ts";
import { renderSystemd } from "../../../src/cli/service/render-systemd.ts";
import { serviceSpec } from "../../../src/cli/service/spec.ts";
import { fail, fakeSystem } from "./fakes.ts";

const HOME = "/home/alex/.facta";
const FILE = "/home/alex/.config/systemd/user/facta.service";
const SYSTEMCTL = "systemctl --user";
const spec = serviceSpec("linux", { home: HOME, logsDir: `${HOME}/logs` });

function setup(env: NodeJS.ProcessEnv = {}) {
  const system = fakeSystem({ home: HOME, userHome: "/home/alex", env });
  const manager = createServiceManager("linux", system.deps);
  if (manager === null) throw new Error("no manager");
  return { system, manager };
}

/** A user manager that knows no facta.service. */
const fresh = (system: ReturnType<typeof setup>["system"]) => system.answers.push([`${SYSTEMCTL} cat`, fail(1)]);
/** The commands that change something. */
const changes = (calls: readonly string[]) => calls.filter((call) => !/ (cat|show-environment|is-active|is-enabled)\b/.test(call));

describe("the systemd user unit", () => {
  it("writes the unit, reloads and enables the first time", async () => {
    const { system, manager } = setup();
    fresh(system);
    expect(await manager.install(spec)).toEqual({ changed: true, started: false });
    expect(system.read(FILE)).toBe(renderSystemd(spec));
    expect(changes(system.calls)).toEqual([`${SYSTEMCTL} daemon-reload`, `${SYSTEMCTL} enable facta.service`]);
  });

  it("does not reload an unchanged, enabled unit", async () => {
    const { system, manager } = setup();
    system.put(FILE, renderSystemd(spec));
    expect(await manager.install(spec)).toEqual({ changed: false, started: false });
    expect(changes(system.calls)).toEqual([]);
    system.answers.push([`${SYSTEMCTL} is-enabled`, fail(1)]);
    await manager.install(spec);
    expect(changes(system.calls)).toEqual([`${SYSTEMCTL} enable facta.service`]);
  });

  it("replaces a changed unit", async () => {
    const { system, manager } = setup();
    system.put(FILE, 'Environment="FACTA_HOME=/home/alex/.facta"\n');
    expect(await manager.install(spec)).toMatchObject({ changed: true });
    expect(changes(system.calls)).toEqual([`${SYSTEMCTL} daemon-reload`, `${SYSTEMCTL} enable facta.service`]);
  });

  it("follows XDG_CONFIG_HOME, but not a relative one", () => {
    expect(setup({ XDG_CONFIG_HOME: "/home/alex/cfg" }).manager.definitionPath()).toBe("/home/alex/cfg/systemd/user/facta.service");
    expect(setup({ XDG_CONFIG_HOME: "cfg" }).manager.definitionPath()).toBe(FILE);
  });

  it("starts, restarts after clearing a start limit, and stops", async () => {
    const { system, manager } = setup();
    system.put(FILE, renderSystemd(spec));
    await manager.start();
    await manager.restart();
    await manager.stop();
    expect(system.calls).toEqual([
      `${SYSTEMCTL} start facta.service`,
      `${SYSTEMCTL} reset-failed facta.service`,
      `${SYSTEMCTL} restart facta.service`,
      `${SYSTEMCTL} stop facta.service`,
    ]);
  });

  it("is running when active and the daemon answers, else stopped", async () => {
    const { system, manager } = setup();
    system.put(FILE, renderSystemd(spec));
    expect(await manager.state()).toBe("stopped");
    system.daemonAnswers = true;
    expect(await manager.state()).toBe("running");
    system.answers.push([`${SYSTEMCTL} is-active`, fail(3)]);
    expect(await manager.state()).toBe("stopped");
  });

  it("is unavailable without a user manager", async () => {
    const { system, manager } = setup();
    system.answers.push([SYSTEMCTL, fail(1, "Failed to connect to bus")]);
    expect(await manager.blocker()).toEqual({ kind: "unavailable" });
    system.put(FILE, renderSystemd(spec));
    expect(await manager.state()).toBe("unavailable");
  });

  it("runs no command for a missing definition or another home's", async () => {
    const { system, manager } = setup();
    expect(await manager.state()).toBe("not-installed");
    system.put(FILE, 'Environment="FACTA_HOME=/home/alex/other"\n');
    expect(await manager.state()).toBe("not-installed");
    expect(await manager.blocker()).toEqual({ kind: "foreign", home: "/home/alex/other" });
    await manager.uninstall();
    await expect(manager.start()).rejects.toThrow("not installed");
    await expect(manager.install(spec)).rejects.toThrow("/home/alex/other");
    expect(system.calls).toEqual([]);
  });

  // The user manager does not follow HOME either: a unit it knows and this home cannot see is another's.
  it("never takes over a unit it knows but has no file for here", async () => {
    const { system, manager } = setup();
    expect(await manager.blocker()).toEqual({ kind: "foreign", home: null });
    await expect(manager.install(spec)).rejects.toThrow("another home");
    expect(changes(system.calls)).toEqual([]);
  });

  it("names the command that removes the unit, without running it", () => {
    const { system, manager } = setup();
    expect(manager.removeCommand()).toBe("systemctl --user stop facta.service; systemctl --user disable facta.service");
    expect(system.calls).toEqual([]);
  });

  it("keeps the unit file when disable fails, and says what systemctl said", async () => {
    const { system, manager } = setup();
    system.put(FILE, renderSystemd(spec));
    system.answers.push([`${SYSTEMCTL} disable`, fail(1, "Failed to connect to bus\nmore")]);
    await expect(manager.uninstall()).rejects.toThrow("disable --now facta.service failed: Failed to connect to bus");
    expect(system.read(FILE)).toBe(renderSystemd(spec));
    expect(system.calls).toEqual([`${SYSTEMCTL} disable --now facta.service`]);
  });

  // The unit is disabled and stopped by then: the second run must still find it and remove the file.
  it("can finish after the file could not be removed", async () => {
    const { system } = setup();
    system.put(FILE, renderSystemd(spec));
    let locked = true;
    const { fs } = system.deps;
    const remove = (path: string) => (locked ? Promise.reject(new Error("EACCES")) : fs.remove(path));
    const manager = createServiceManager("linux", { ...system.deps, fs: { ...fs, remove } }) as ServiceManager;
    await expect(manager.uninstall()).rejects.toThrow("EACCES");
    system.answers.push([`${SYSTEMCTL} is-`, fail(1)]);
    expect(await manager.registration()).toBe("idle");
    locked = false;
    await manager.uninstall();
    expect(system.files.size).toBe(0);
  });

  it("disables, removes and reloads on uninstall", async () => {
    const { system, manager } = setup();
    system.put(FILE, renderSystemd(spec));
    await manager.uninstall();
    expect(system.calls).toEqual([`${SYSTEMCTL} disable --now facta.service`, `${SYSTEMCTL} daemon-reload`]);
    expect(system.files.size).toBe(0);
  });
});
