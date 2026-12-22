import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { runDaemon } from "../../daemon/main.ts";

/**
 * `facta daemon`: runs in the foreground; FACTA_HOME selects the home.
 * `facta daemon --detach` (Windows only): starts the daemon in a new process outside this one's
 * tree and exits 0 once that process is created (1 if it cannot be). The MCP shim uses it because
 * Claude Code ends the shim's whole process tree; #27 reuses it for the logon task.
 */
export async function run(args: readonly string[]): Promise<number> {
  let detach = false;
  try {
    const { values } = parseArgs({ args: [...args], options: { detach: { type: "boolean" } }, allowPositionals: false, strict: true });
    detach = values.detach === true;
  } catch (error) {
    process.stderr.write(`facta daemon: ${error instanceof Error ? error.message : "invalid arguments"}\n`);
    return 2;
  }
  if (!detach) return runDaemon();
  if (process.platform !== "win32") {
    process.stderr.write("facta daemon: --detach is only supported on Windows; other platforms start the daemon with detached: true\n");
    return 2;
  }
  return detachDaemon(process.execPath, process.argv[1]);
}

export async function detachDaemon(execPath: string, entry: string | undefined): Promise<number> {
  if (entry === undefined) {
    process.stderr.write("facta daemon: cannot find the facta entry point\n");
    return 1;
  }
  try {
    const child = spawn(execPath, [entry, "daemon"], { detached: true, windowsHide: true, stdio: "ignore", env: process.env });
    // The caller exits with the returned code, so wait until Node says whether the process exists.
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    return 0;
  } catch (error) {
    process.stderr.write(`facta daemon: could not start the daemon (${errorLabel(error)})\n`);
    return 1;
  }
}

/** The code or name only: the message of a spawn error carries paths. */
function errorLabel(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  return "code" in error && typeof error.code === "string" ? error.code : error.name;
}
