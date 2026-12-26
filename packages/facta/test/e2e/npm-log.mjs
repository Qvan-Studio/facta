import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

/*
 * npx prints nothing when a package's install script fails (#118): only npm's own log says why.
 * Nothing here may fail the run: the call's own error is the one that counts.
 */

const LINES = 40;

function newestLog(dir) {
  const logs = readdirSync(dir).filter((name) => name.endsWith(".log")).map((name) => join(dir, name));
  return logs.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

function printNpmLog(cache, write) {
  try {
    const log = newestLog(join(cache, "_logs"));
    const lines = readFileSync(log, "utf8").trimEnd().split(/\r?\n/).slice(-LINES);
    write(`\n-- the end of npm's log, ${basename(log)}\n${lines.join("\n")}\n-- end of npm's log\n`);
  } catch (error) {
    write(`\n-- no npm log to show: ${error.message}\n`);
  }
}

/** Runs `work`; when it throws and `program` is npm or npx, prints the end of npm's log first. */
export async function withNpmLog(program, env, work, write = (text) => process.stdout.write(text)) {
  try {
    return await work();
  } catch (error) {
    if (/^np[mx](\.cmd)?$/i.test(basename(program))) printNpmLog(env.npm_config_cache, write);
    throw error;
  }
}
