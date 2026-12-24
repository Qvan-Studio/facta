import { spawn } from "node:child_process";

/* Running a program in the install E2E: its output is shown as it comes and returned at the end. */

/** cmd.exe expands or ends a quoted argument on these, and there is no way to escape them. */
const CMD_UNSAFE = /["%^!\r\n]/;

/** The `/s /c` argument that runs a batch file (`npx.cmd`, `npm.cmd`), which Node cannot spawn. */
export function cmdCommandLine(words) {
  const unsafe = words.find((word) => CMD_UNSAFE.test(word));
  if (unsafe !== undefined) throw new Error(`Cannot pass ${JSON.stringify(unsafe)} through cmd.exe`);
  return `"${words.map((word) => `"${word}"`).join(" ")}"`;
}

function start(program, args, options) {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(program)) return spawn(program, args, options);
  return spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", cmdCommandLine([program, ...args])], {
    ...options,
    windowsVerbatimArguments: true,
  });
}

/**
 * Resolves with `{ code, pid, stdout, stderr }`; rejects when the program cannot start or takes too long.
 * `verbatim` hands Windows the arguments unquoted.
 */
export function run(program, args, { cwd, env, input = "", timeoutMs = 60_000, quiet = false, verbatim = false } = {}) {
  const child = start(program, args, { cwd, env, windowsHide: true, windowsVerbatimArguments: verbatim });
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"]) {
    child[name].setEncoding("utf8");
    child[name].on("data", (chunk) => {
      output[name] += chunk;
      if (!quiet) process[name].write(chunk);
    });
  }
  child.stdin.on("error", () => undefined); // a program that exits without reading
  child.stdin.end(input);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${program} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, pid: child.pid, ...output });
    });
  });
}
