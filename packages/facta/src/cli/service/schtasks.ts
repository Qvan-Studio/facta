import { win32 } from "node:path";
import { SERVICE_DIR, TASK_FILE } from "../../home/data-files.ts";
import { blockedError, mustRun, notInstalled, orUndo, putBack } from "./definition.ts";
import { encodeUtf16Le } from "./escape.ts";
import { renderTaskXml } from "./render-task-xml.ts";
import { registeredTask, schtasksProgram, type Task } from "./schtasks-task.ts";
import { taskName } from "./spec.ts";
import {
  ServiceError,
  ServiceRefusedError,
  type Registration,
  type ServiceBlocker,
  type ServiceDeps,
  type ServiceManager,
  type ServiceSpec,
  type ServiceState,
} from "./types.ts";

/*
 * Windows: a logon Scheduled Task. Its definition lives in the home, so the file always belongs to
 * this home; the registered task is one per user, so a marker in it says whose home it runs.
 */

const STOP_TIMEOUT_MS = 10_000;

function context(deps: ServiceDeps) {
  const path = win32.join(deps.home, SERVICE_DIR, TASK_FILE);
  const written = async (): Promise<boolean> => (await deps.fs.read(path)) !== null;
  const schtasks = (...args: string[]): Promise<void> => mustRun(deps, schtasksProgram(deps), args);
  const name = taskName(deps.user.username);
  const query = (): Promise<Task> => registeredTask(deps, name);
  return {
    path,
    name,
    query,
    written,
    schtasks,
    render: (spec: ServiceSpec): string => renderTaskXml(spec, `${deps.user.domain}\\${deps.user.username}`),
    run: (): Promise<void> => schtasks("/Run", "/TN", name),
    async assertOwn(): Promise<void> {
      if (!(await written()) || (await query()).owner !== "this") throw notInstalled();
    },
  };
}

type Scheduled = ReturnType<typeof context>;

function blockerOf(task: Task): ServiceBlocker | null {
  if (task.owner === "unknown") return { kind: "unavailable" };
  return task.owner === "other" ? { kind: "foreign", home: task.home } : null;
}

/** What `schtasks` said, unless the code page garbled it. */
function said(stderr: string, code: number): string {
  const first = stderr.trim().split(/\r?\n/)[0] ?? "";
  return /^[\x20-\x7e]+$/.test(first) ? first : `exit code ${code}`;
}

/** `/Create`. With no task of ours to replace, a refusal means this account cannot have one. */
async function create(scheduled: Scheduled, deps: ServiceDeps, replacing: boolean): Promise<void> {
  const args = ["/Create", "/TN", scheduled.name, "/XML", scheduled.path, "/F"];
  if (replacing) return scheduled.schtasks(...args);
  const { code, stderr } = await deps.exec(schtasksProgram(deps), args);
  if (code === 0) return;
  if (code !== null) throw new ServiceRefusedError(`Task Scheduler refused ${scheduled.name} (${said(stderr, code)})`);
  // Killed for taking too long: it may still have registered the task.
  await deps.exec(schtasksProgram(deps), ["/Delete", "/TN", scheduled.name, "/F"]);
  throw new ServiceError(`schtasks ${args.join(" ")} failed: ${stderr.trim()}`);
}

async function install(scheduled: Scheduled, deps: ServiceDeps, spec: ServiceSpec): Promise<{ changed: boolean; started: boolean }> {
  const task = await scheduled.query();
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
      await create(scheduled, deps, task.owner === "this");
    },
    () => putBack(deps.fs, scheduled.path, previous === null ? null : encodeUtf16Le(previous)),
  );
  return { changed, started: false };
}

/** The task outlives a deleted definition file, so it is asked for first. */
async function registration(scheduled: Scheduled): Promise<Registration> {
  const { owner } = await scheduled.query();
  if (owner === "this") return "loaded";
  // Without a file, a manager that does not answer must not hold up a home that never had a service.
  if (!(await scheduled.written())) return "none";
  return owner === "unknown" || owner === "unanswered" ? "unreachable" : "idle";
}

async function state(scheduled: Scheduled, deps: ServiceDeps): Promise<ServiceState> {
  if (!(await scheduled.written())) return "not-installed";
  const { owner } = await scheduled.query();
  if (owner === "unknown" || owner === "unanswered") return "unavailable";
  if (owner !== "this") return "not-installed";
  return (await deps.daemon.answers()) ? "running" : "stopped";
}

async function uninstall(scheduled: Scheduled, deps: ServiceDeps): Promise<void> {
  if ((await scheduled.query()).owner === "this") {
    await deps.daemon.shutdownAndWait(STOP_TIMEOUT_MS);
    await scheduled.schtasks("/Delete", "/TN", scheduled.name, "/F");
  }
  await deps.fs.remove(scheduled.path);
}

export function schtasksManager(deps: ServiceDeps): ServiceManager {
  const scheduled = context(deps);
  return {
    kind: "schtasks",
    definitionPath: () => scheduled.path,
    removeCommand: () => `schtasks /Delete /TN "${scheduled.name}"`,
    blocker: async () => blockerOf(await scheduled.query()),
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
    registration: () => registration(scheduled),
    state: () => state(scheduled, deps),
  };
}
