import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { runDaemon } from "../../daemon/main.ts";

/**
 * `facta daemon`: runs in the foreground; FACTA_HOME selects the home.
 * `facta daemon --detach` (Windows only): starts the daemon in a new process outside this one's
 * tree and exits 0. The MCP shim uses it because Claude Code ends the shim's whole process tree;
 * #27 reuses it for the logon task.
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
  return detachDaemon();
}

function detachDaemon(): number {
  const entry = process.argv[1];
  if (entry === undefined) {
    process.stderr.write("facta daemon: cannot find the facta entry point\n");
    return 1;
  }
  const child = spawn(process.execPath, [entry, "daemon"], { detached: true, windowsHide: true, stdio: "ignore", env: process.env });
  child.on("error", () => undefined);
  child.unref();
  return 0;
}
