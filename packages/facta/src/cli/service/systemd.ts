import { posix } from "node:path";
import { blockedError, mustRun, notInstalled, orUndo, putBack, readDefinition } from "./definition.ts";
import { homeInUnit, renderSystemd } from "./render-systemd.ts";
import { SYSTEMD_UNIT } from "./spec.ts";
import type { Registration, ServiceBlocker, ServiceDeps, ServiceManager, ServiceSpec, ServiceState } from "./types.ts";

/*
 * Linux: a `systemd --user` unit. The user manager does not follow HOME, so nothing here changes a
 * unit without first finding this home's definition, or no unit at all. Lingering is never enabled:
 * the daemon stops with the user's last session.
 */

function unitDir({ env, userHome }: ServiceDeps): string {
  const configured = env.XDG_CONFIG_HOME ?? "";
  const config = posix.isAbsolute(configured) ? configured : posix.join(userHome, ".config");
  return posix.join(config, "systemd", "user");
}

function context(deps: ServiceDeps) {
  const path = posix.join(unitDir(deps), SYSTEMD_UNIT);
  const succeeds = async (...args: string[]): Promise<boolean> => (await deps.exec("systemctl", ["--user", ...args])).code === 0;
  return {
    path,
    succeeds,
    systemctl: (...args: string[]): Promise<void> => mustRun(deps, "systemctl", ["--user", ...args]),
    definition: () => readDefinition(deps, path, homeInUnit),
    /** Fails in containers and WSL without systemd. */
    hasManager: () => succeeds("show-environment"),
    async assertOwn(): Promise<void> {
      if ((await readDefinition(deps, path, homeInUnit)).owner !== "this") throw notInstalled();
    },
  };
}

type Systemd = ReturnType<typeof context>;

async function blockerOf(unit: Systemd): Promise<ServiceBlocker | null> {
  const definition = await unit.definition();
  if (definition.owner === "other") return { kind: "foreign", home: definition.home };
  if (!(await unit.hasManager())) return { kind: "unavailable" };
  if (definition.owner === "this") return null;
  return (await unit.succeeds("cat", SYSTEMD_UNIT)) ? { kind: "foreign", home: null } : null;
}

async function install(unit: Systemd, deps: ServiceDeps, spec: ServiceSpec): Promise<{ changed: boolean; started: boolean }> {
  const blocker = await blockerOf(unit);
  if (blocker !== null) throw blockedError(blocker);
  const content = renderSystemd(spec);
  const previous = await deps.fs.read(unit.path);
  const changed = previous !== content;
  if (changed) await deps.fs.mkdir(spec.logDir);
  await orUndo(
    async () => {
      if (changed) {
        await deps.fs.write(unit.path, content);
        await unit.systemctl("daemon-reload");
      }
      if (changed || !(await unit.succeeds("is-enabled", SYSTEMD_UNIT))) await unit.systemctl("enable", SYSTEMD_UNIT);
    },
    // An unchanged file stays: the next `install` sees that the unit is not enabled.
    async () => {
      if (!changed) return;
      // `disable` needs the file, to know which links `enable` made.
      if (previous === null) await unit.succeeds("disable", SYSTEMD_UNIT);
      await putBack(deps.fs, unit.path, previous);
      await unit.succeeds("daemon-reload");
    },
  );
  return { changed, started: false };
}

async function registration(unit: Systemd): Promise<Registration> {
  if ((await unit.definition()).owner !== "this") return "none";
  const loaded = (await unit.succeeds("is-enabled", SYSTEMD_UNIT)) || (await unit.succeeds("is-active", SYSTEMD_UNIT));
  if (loaded) return "loaded";
  return (await unit.hasManager()) ? "idle" : "unreachable";
}

async function state(unit: Systemd, deps: ServiceDeps): Promise<ServiceState> {
  if ((await unit.definition()).owner !== "this") return "not-installed";
  if (await unit.succeeds("is-active", SYSTEMD_UNIT)) return (await deps.daemon.answers()) ? "running" : "stopped";
  return (await unit.hasManager()) ? "stopped" : "unavailable";
}

export function systemdManager(deps: ServiceDeps): ServiceManager {
  const unit = context(deps);
  return {
    kind: "systemd",
    definitionPath: () => unit.path,
    // Not `disable --now`: with the unit file gone it gives up before it stops anything. `;`, so both run.
    removeCommand: () => `systemctl --user stop ${SYSTEMD_UNIT}; systemctl --user disable ${SYSTEMD_UNIT}`,
    blocker: () => blockerOf(unit),
    isCurrent: async (spec) => (await deps.fs.read(unit.path)) === renderSystemd(spec),
    install: (spec) => install(unit, deps, spec),
    async start() {
      await unit.assertOwn();
      await unit.systemctl("start", SYSTEMD_UNIT);
    },
    async restart() {
      await unit.assertOwn();
      // A daemon that kept failing has used up its start limit; a restart must still work.
      await unit.succeeds("reset-failed", SYSTEMD_UNIT);
      await unit.systemctl("restart", SYSTEMD_UNIT);
    },
    async stop() {
      if ((await unit.definition()).owner === "this") await unit.systemctl("stop", SYSTEMD_UNIT);
    },
    async uninstall() {
      if ((await unit.definition()).owner !== "this") return;
      // Without its file a unit that still runs cannot be told as this home's, so a failure keeps it.
      await unit.systemctl("disable", "--now", SYSTEMD_UNIT);
      await deps.fs.remove(unit.path);
      await unit.succeeds("daemon-reload");
    },
    registration: () => registration(unit),
    state: () => state(unit, deps),
  };
}
