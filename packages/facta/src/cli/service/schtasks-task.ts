import { systemProgram } from "../system-program.ts";
import { commandInTask, homeHash, homeHashInTask } from "./render-task-xml.ts";
import type { ServiceDeps } from "./types.ts";

/* Whose the registered Scheduled Task is. */

export type Task =
  | { readonly owner: "none" | "this" }
  | { readonly owner: "other"; readonly home: string | null }
  /** `/Query` failed and so did the list: there may be a task or not. */
  | { readonly owner: "unanswered" }
  /** `schtasks` could not run. */
  | { readonly owner: "unknown" };

export const schtasksProgram = ({ env }: ServiceDeps): string => systemProgram("schtasks.exe", env);

const HOME_OF_COMMAND = /\\current\\bin\\facta\.cmd$/i;

/** The other task's home, only when its command came through the code page intact: the hash says so. */
function namedHome(xml: string, hash: string): string | null {
  const command = commandInTask(xml);
  if (command === null || !HOME_OF_COMMAND.test(command)) return null;
  const home = command.replace(HOME_OF_COMMAND, "");
  return homeHash(home) === hash ? home : null;
}

function ownerIn(xml: string, home: string): Task {
  const hash = homeHashInTask(xml);
  // Without the marker someone else made this task, whatever it runs.
  if (hash === null) return { owner: "other", home: null };
  return hash === homeHash(home) ? { owner: "this" } : { owner: "other", home: namedHome(xml, hash) };
}

/**
 * `/Query` fails the same way for a task that is not there and for one this account may not read,
 * with a message in the user's language. The list tells them apart by the name, which is ASCII.
 */
async function unqueried(deps: ServiceDeps, name: string): Promise<Task> {
  const { code, stdout } = await deps.exec(schtasksProgram(deps), ["/Query", "/FO", "CSV", "/NH"]);
  if (code === null) return { owner: "unknown" };
  const entry = `"${name.toLowerCase()}",`;
  if (stdout.split("\n").some((line) => line.toLowerCase().startsWith(entry))) return { owner: "other", home: null };
  return { owner: code === 0 ? "none" : "unanswered" };
}

export async function registeredTask(deps: ServiceDeps, name: string): Promise<Task> {
  const { code, stdout } = await deps.exec(schtasksProgram(deps), ["/Query", "/TN", name, "/XML"]);
  if (code === null) return { owner: "unknown" };
  return code === 0 ? ownerIn(stdout, deps.home) : unqueried(deps, name);
}
