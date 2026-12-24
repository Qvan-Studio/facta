import { win32 } from "node:path";
import { blockedError, mustRun, notInstalled, orUndo, putBack } from "./definition.ts";
import { encodeUtf16Le } from "./escape.ts";
import { commandInTask, renderTaskXml } from "./render-task-xml.ts";
import { TASK_NAME } from "./spec.ts";
import type { Registration, ServiceBlocker, ServiceDeps, ServiceManager, ServiceSpec, ServiceState } from "./types.ts";

/*
 * Windows: a logon Scheduled Task. Its definition lives in the home, so the file always belongs to
 * this home; the registered task is one per machine, so its command says whose it is.
 */

const STOP_TIMEOUT_MS = 10_000;

type Task =
  | { readonly owner: "none" | "this" }
  | { readonly owner: "other"; readonly home: string | null }
  /** `schtasks` could not run. */
  | { readonly owner: "unknown" };

/** `schtasks` prints in the console's code page: only ASCII survives, and case does not matter. */
const comparable = (path: string): string => path.toLowerCase().replace(/[^\x20-\x3e\x40-\x7e]/g, "");

const HOME_OF_COMMAND = /\\current\\bin\\facta\.cmd$/i;

async function registeredTask({ exec, home }: ServiceDeps): Promise<Task> {
  const { code, stdout } = await exec("schtasks", ["/Query", "/TN", TASK_NAME, "/XML"]);
  if (code === null) return { owner: "unknown" };
  if (code !== 0) return { owner: "none" };
  const command = commandInTask(stdout);
  const own = win32.join(home, "current", "bin", "facta.cmd");
  if (command !== null && comparable(command) === comparable(own)) return { owner: "this" };
  return { owner: "other", home: command !== null && HOME_OF_COMMAND.test(command) ? command.replace(HOME_OF_COMMAND, "") : null };
}

function context(deps: ServiceDeps) {
  const path = win32.join(deps.home, "service", "facta-task.xml");
  const written = async (): Promise<boolean> => (await deps.fs.read(path)) !== null;
  const schtasks = (...args: string[]): Promise<void> => mustRun(deps, "schtasks", args);
  return {
    path,
    written,
    schtasks,
    render: (spec: ServiceSpec): string => renderTaskXml(spec, `${deps.user.domain}\\${deps.user.username}`),
    run: (): Promise<void> => schtasks("/Run", "/TN", TASK_NAME),
    async assertOwn(): Promise<void> {
      if (!(await written()) || (await registeredTask(deps)).owner !== "this") throw notInstalled();
    },
  };
}

type Scheduled = ReturnType<typeof context>;

function blockerOf(task: Task): ServiceBlocker | null {
  if (task.owner === "unknown") return { kind: "unavailable" };
  return task.owner === "other" ? { kind: "foreign", home: task.home } : null;
}

async function install(scheduled: Scheduled, deps: ServiceDeps, spec: ServiceSpec): Promise<{ changed: boolean; started: boolean }> {
  const task = await registeredTask(deps);
  const blocker = blockerOf(task);
  if (blocker !== null) throw blockedError(blocker);
  const content = scheduled.render(spec);
  const previous = await deps.fs.read(scheduled.path);
  const changed = previous !== content;
  if (!changed && task.owner === "this") return { changed: false, started: false };
  await deps.fs.mkdir(spec.logDir);
  await orUndo(
    async () => {
      await deps.fs.write(scheduled.path, encodeUtf16Le(content));
      await scheduled.schtasks("/Create", "/TN", TASK_NAME, "/XML", scheduled.path, "/F");
    },
    async () => {
      // A `/Create` that was killed for taking too long may still have registered the task.
      if (task.owner === "none") await deps.exec("schtasks", ["/Delete", "/TN", TASK_NAME, "/F"]);
      await putBack(deps.fs, scheduled.path, previous === null ? null : encodeUtf16Le(previous));
    },
  );
  return { changed, started: false };
}

async function registration(scheduled: Scheduled, deps: ServiceDeps): Promise<Registration> {
  if (!(await scheduled.written())) return "none";
  const { owner } = await registeredTask(deps);
  if (owner === "unknown") return "unreachable";
  return owner === "this" ? "loaded" : "idle";
}

async function state(scheduled: Scheduled, deps: ServiceDeps): Promise<ServiceState> {
  if (!(await scheduled.written())) return "not-installed";
  const { owner } = await registeredTask(deps);
  if (owner === "unknown") return "unavailable";
  if (owner !== "this") return "not-installed";
  return (await deps.daemon.answers()) ? "running" : "stopped";
}

async function uninstall(scheduled: Scheduled, deps: ServiceDeps): Promise<void> {
  if (!(await scheduled.written())) return;
  if ((await registeredTask(deps)).owner === "this") {
    await deps.daemon.shutdownAndWait(STOP_TIMEOUT_MS);
    await scheduled.schtasks("/Delete", "/TN", TASK_NAME, "/F");
  }
  await deps.fs.remove(scheduled.path);
}

export function schtasksManager(deps: ServiceDeps): ServiceManager {
  const scheduled = context(deps);
  return {
    kind: "schtasks",
    definitionPath: () => scheduled.path,
    blocker: async () => blockerOf(await registeredTask(deps)),
    isCurrent: async (spec) => (await deps.fs.read(scheduled.path)) === scheduled.render(spec),
    install: (spec) => install(scheduled, deps, spec),
    async start() {
      await scheduled.assertOwn();
      await scheduled.run();
    },
    async restart() {
      await scheduled.assertOwn();
      // `/End` would only end the launcher, which has already exited.
      await deps.daemon.shutdownAndWait(STOP_TIMEOUT_MS);
      await scheduled.run();
    },
    async stop() {
      if (await scheduled.written()) await deps.daemon.shutdownAndWait(STOP_TIMEOUT_MS);
    },
    uninstall: () => uninstall(scheduled, deps),
    registration: () => registration(scheduled, deps),
    state: () => state(scheduled, deps),
  };
}
