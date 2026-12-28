import { posix } from "node:path";
import { blockedError, mustRun, notInstalled, orUndo, putBack, readDefinition } from "./definition.ts";
import { homeInPlist, renderLaunchd } from "./render-launchd.ts";
import { LAUNCHD_LABEL } from "./spec.ts";
import type { Registration, ServiceBlocker, ServiceDeps, ServiceManager, ServiceSpec, ServiceState } from "./types.ts";

/*
 * macOS: a LaunchAgent in the user's GUI domain. That domain does not follow HOME, so nothing here
 * changes a job without first finding this home's definition, or nothing loaded at all.
 * `launchctl print` output is never parsed, only its exit code (launchctl(1)).
 */

/** `bootout` returns before the job is gone, and `bootstrap` fails until it is. */
const BOOTSTRAP_ATTEMPTS = 20;
const BOOTSTRAP_WAIT_MS = 250;

function context(deps: ServiceDeps) {
  const path = posix.join(deps.userHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  const domain = `gui/${deps.user.uid}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const succeeds = async (args: readonly string[]): Promise<boolean> => (await deps.exec("launchctl", args)).code === 0;
  const launchctl = (args: readonly string[]): Promise<void> => mustRun(deps, "launchctl", args);
  return {
    path,
    domain,
    target,
    launchctl,
    succeeds,
    definition: () => readDefinition(deps, path, homeInPlist),
    loaded: () => succeeds(["print", target]),
    /** False without a GUI session: over SSH only, for one. */
    hasDomain: () => succeeds(["print", domain]),
    async bootstrap(): Promise<void> {
      for (let attempt = 1; attempt < BOOTSTRAP_ATTEMPTS; attempt++) {
        if (await succeeds(["bootstrap", domain, path])) return;
        await deps.sleep(BOOTSTRAP_WAIT_MS);
      }
      await launchctl(["bootstrap", domain, path]);
    },
    async assertOwn(): Promise<void> {
      if ((await readDefinition(deps, path, homeInPlist)).owner !== "this") throw notInstalled();
    },
  };
}

type Launchd = ReturnType<typeof context>;

async function blockerOf(job: Launchd): Promise<ServiceBlocker | null> {
  const definition = await job.definition();
  if (definition.owner === "other") return { kind: "foreign", home: definition.home };
  if (await job.loaded()) return definition.owner === "this" ? null : { kind: "foreign", home: null };
  return (await job.hasDomain()) ? null : { kind: "unavailable" };
}

async function install(job: Launchd, deps: ServiceDeps, spec: ServiceSpec): Promise<{ changed: boolean; started: boolean }> {
  const blocker = await blockerOf(job);
  if (blocker !== null) throw blockedError(blocker);
  const content = renderLaunchd(spec);
  const previous = await deps.fs.read(job.path);
  const changed = previous !== content;
  const loaded = await job.loaded();
  if (loaded && !changed) return { changed: false, started: false };
  await deps.fs.mkdir(spec.logDir); // launchd creates the log files, not their directory
  await orUndo(
    async () => {
      if (changed) await deps.fs.write(job.path, content);
      if (loaded) await job.launchctl(["bootout", job.target]);
      await job.bootstrap();
    },
    () => undoInstall(job, deps, { previous, changed, loaded }),
  );
  return { changed, started: true };
}

interface Before {
  readonly previous: string | null;
  readonly changed: boolean;
  readonly loaded: boolean;
}

async function undoInstall(job: Launchd, deps: ServiceDeps, { previous, changed, loaded }: Before): Promise<void> {
  // Nothing was loaded before: whatever is now comes from the failed attempt.
  if (!loaded) await job.succeeds(["bootout", job.target]);
  if (changed) await putBack(deps.fs, job.path, previous);
  // The old job may be booted out already. It is loaded again if it will: the failure to report is the first one.
  if (loaded && !(await job.loaded())) await job.succeeds(["bootstrap", job.domain, job.path]);
}

async function registration(job: Launchd): Promise<Registration> {
  if ((await job.definition()).owner !== "this") return "none";
  if (await job.loaded()) return "loaded";
  return (await job.hasDomain()) ? "idle" : "unreachable";
}

async function state(job: Launchd, deps: ServiceDeps): Promise<ServiceState> {
  if ((await job.definition()).owner !== "this") return "not-installed";
  if (await job.loaded()) return (await deps.daemon.answers()) ? "running" : "stopped";
  return (await job.hasDomain()) ? "stopped" : "unavailable";
}

export function launchdManager(deps: ServiceDeps): ServiceManager {
  const job = context(deps);
  return {
    kind: "launchd",
    definitionPath: () => job.path,
    removeCommand: () => `launchctl bootout ${job.target}`,
    blocker: () => blockerOf(job),
    isCurrent: async (spec) => (await deps.fs.read(job.path)) === renderLaunchd(spec),
    install: (spec) => install(job, deps, spec),
    async start() {
      await job.assertOwn();
      if (await job.succeeds(["kickstart", job.target])) return;
      await job.bootstrap(); // not loaded: the user booted it out, or has not logged in since
      await job.launchctl(["kickstart", job.target]);
    },
    async restart() {
      await job.assertOwn();
      if (await job.succeeds(["kickstart", "-k", job.target])) return;
      await job.bootstrap(); // RunAtLoad starts it
    },
    async stop() {
      // `bootout`, since KeepAlive would start a killed daemon again.
      if ((await job.definition()).owner === "this" && (await job.loaded())) await job.launchctl(["bootout", job.target]);
    },
    async uninstall() {
      if ((await job.definition()).owner !== "this") return;
      if (await job.loaded()) await job.launchctl(["bootout", job.target]);
      await deps.fs.remove(job.path);
    },
    registration: () => registration(job),
    state: () => state(job, deps),
  };
}
