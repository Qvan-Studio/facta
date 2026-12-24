import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { ServiceError, type ServiceBlocker, type ServiceDeps, type ServiceFs } from "./types.ts";

/* What the three managers share: whose definition is on disk, and running their commands. */

export type Definition =
  | { readonly owner: "none" }
  | { readonly owner: "this"; readonly text: string }
  | { readonly owner: "other"; readonly home: string | null };

/** The same directory, also when one path reaches it through a link. */
function sameHome(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** Reads the definition and whose it is. No command runs here. */
export async function readDefinition(
  { fs, home }: ServiceDeps,
  path: string,
  homeIn: (text: string) => string | null,
): Promise<Definition> {
  const text = await fs.read(path);
  if (text === null) return { owner: "none" };
  const named = homeIn(text);
  return named !== null && sameHome(named, home) ? { owner: "this", text } : { owner: "other", home: named };
}

export function blockedError(blocker: ServiceBlocker): ServiceError {
  if (blocker.kind === "unavailable") return new ServiceError("There is no user service manager");
  return new ServiceError(`The service already runs Facta from ${blocker.home ?? "another home"}`);
}

export const notInstalled = (): ServiceError => new ServiceError("The service is not installed for this home");

/** Runs the registration of a definition. When it fails, `undo` runs and the failure is passed on. */
export async function orUndo(register: () => Promise<void>, undo: () => Promise<unknown>): Promise<void> {
  try {
    await register();
  } catch (error) {
    await undo().catch((failed: unknown) => {
      throw new ServiceError(`${messageOf(error)}; undoing it failed too: ${messageOf(failed)}`);
    });
    throw error;
  }
}

/** The file as it was: `previous` again, or gone when there was none. */
export function putBack(fs: ServiceFs, path: string, previous: string | Uint8Array | null): Promise<void> {
  return previous === null ? fs.remove(path) : fs.write(path, previous);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs a command that must succeed. */
export async function mustRun({ exec }: ServiceDeps, program: string, args: readonly string[]): Promise<void> {
  const { code, stderr } = await exec(program, args);
  if (code === 0) return;
  const said = stderr.trim().split("\n")[0] || `exit code ${code}`;
  throw new ServiceError(`${program} ${args.join(" ")} failed: ${said}`);
}
