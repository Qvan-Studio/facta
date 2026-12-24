import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServiceFor, startInstalledService } from "../../src/cli/service-access.ts";
import { createServiceManager } from "../../src/cli/service/index.ts";
import { serviceSpec } from "../../src/cli/service/spec.ts";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";
import { DaemonConnectionError, type DaemonClient } from "../../src/ipc/client.ts";
import { ensureDaemon } from "../../src/mcp/autostart.ts";
import { fail, fakeSystem, type FakeSystem } from "../cli/service/fakes.ts";

/* The shim and an installed service, with a recording exec: no command reaches this machine's. */

const FAKE_CLIENT: DaemonClient = { call: () => Promise.reject(new Error("unused")), close: () => undefined, closed: false, daemonVersion: "0.1.0" };

describe("ensureDaemon with a service", () => {
  let home = "";
  let paths: FactaPaths;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "f-"));
    paths = factaPaths({ FACTA_HOME: home });
    await ensurePrivateDir(paths.home);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  function service(installedFor: string | null) {
    const system = fakeSystem({ home: paths.home, userHome: "/made/up/user" });
    const manager = createServiceManager("darwin", system.deps);
    if (manager === null) throw new Error("no manager");
    if (installedFor !== null) system.put(manager.definitionPath(), `<key>FACTA_HOME</key><string>${installedFor}</string>`);
    return { system, manager };
  }

  /** The daemon is down at first and answers on the second attempt. */
  async function ensure({ manager }: ReturnType<typeof service>): Promise<number> {
    let attempts = 0;
    const spawnDaemon = vi.fn();
    await ensureDaemon({
      paths,
      connect: () => (++attempts === 1 ? Promise.reject(new DaemonConnectionError("(ENOENT)")) : Promise.resolve(FAKE_CLIENT)),
      spawnDaemon,
      startService: () => startInstalledService(paths, manager),
      sleep: async () => undefined,
    });
    return spawnDaemon.mock.calls.length;
  }

  const started = (system: FakeSystem): string[] => system.calls.filter((call) => call.startsWith("launchctl kickstart"));

  it("starts an installed service and never spawns a daemon", async () => {
    const installed = service(paths.home);
    expect(await ensure(installed)).toBe(0);
    expect(started(installed.system)).toHaveLength(1);
  });

  it("spawns none either when the service does not start", async () => {
    const installed = service(paths.home);
    installed.system.answers.push(["launchctl kickstart", fail()], ["launchctl bootstrap", fail()]);
    expect(await ensure(installed)).toBe(0);
  });

  it.each([[null], ["/made/up/other"]])("spawns its own, running no command, when the definition is for %j", async (home) => {
    const installed = service(home);
    expect(await ensure(installed)).toBe(1);
    expect(installed.system.calls).toEqual([]);
  });

  it("spawns its own when there is no service manager to use", async () => {
    const installed = service(paths.home);
    installed.system.answers.push(["launchctl print", fail()]);
    expect(await ensure(installed)).toBe(1);
  });

  it("spawns its own after the first registration of the service failed", async () => {
    const installed = service(null);
    installed.system.answers.push(["launchctl print gui/-1/", fail()], ["launchctl print gui/501/", fail()], ["launchctl bootstrap", fail()]);
    await expect(installed.manager.install(serviceSpec("darwin", paths))).rejects.toThrow();
    installed.system.calls.length = 0;
    expect(await ensure(installed)).toBe(1);
    expect(installed.system.calls).toEqual([]);
  });

  // The real composition root over an empty user home: this proves it reads the definition there and
  // answers from that alone. A real service of the developer's lives under the real HOME, unread here.
  it.runIf(process.platform !== "win32")("finds no service for a home without a definition", async () => {
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", ""); // set on some machines: systemd's units would be looked for there
    const manager = createServiceFor(paths);
    expect(manager?.definitionPath().startsWith(home)).toBe(true);
    expect(await manager?.state()).toBe("not-installed");
    expect(await startInstalledService(paths, manager)).toBe(false);
  });
});
