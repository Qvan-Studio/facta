import { spawn, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";

/*
 * Running another program (the `claude` CLI): no shell, no input, bounded output and time.
 * The promise never rejects. A program that could not run or did not finish has a null code, and
 * `stderr` says why.
 */

export interface ExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type Exec = (program: string, args: readonly string[], opts?: { timeoutMs?: number }) => Promise<ExecResult>;

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 1_048_576;
/** How long output may still arrive after the exit, when a grandchild holds the pipes open. */
const DRAIN_MS = 500;
/** cmd.exe expands or ends a quoted argument on these, and there is no way to escape them. */
const CMD_UNSAFE = /["%^!\r\n]/;

/** The `/s /c` argument that runs a batch file, or null when an argument cannot be passed to one. */
export function cmdCommandLine(program: string, args: readonly string[]): string | null {
  const words = [program, ...args];
  if (words.some((word) => CMD_UNSAFE.test(word))) return null;
  // Trailing backslashes are doubled: `"C:\dir\"` would otherwise swallow its closing quote.
  return `"${words.map((word) => `"${word.replace(/\\+$/, "$&$&")}"`).join(" ")}"`;
}

function start(program: string, args: readonly string[]): ChildProcess | string {
  const stdio: ["ignore", "pipe", "pipe"] = ["ignore", "pipe", "pipe"];
  try {
    if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(program)) {
      return spawn(program, [...args], { stdio, windowsHide: true });
    }
    // Node refuses to spawn batch files without a shell.
    const line = cmdCommandLine(program, args);
    if (line === null) return 'cannot pass an argument containing " % ^ ! or a line break to a .cmd file';
    const comSpec = process.env.ComSpec ?? "cmd.exe";
    return spawn(comSpec, ["/d", "/s", "/c", line], { stdio, windowsHide: true, windowsVerbatimArguments: true });
  } catch (error) {
    return error instanceof Error ? error.message : "could not start the program";
  }
}

/** On Windows `kill` ends only cmd.exe and leaves what the batch file started. */
function killTree(child: ChildProcess): void {
  if (process.platform !== "win32" || child.pid === undefined) {
    child.kill("SIGKILL");
    return;
  }
  const taskkill = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  spawn(taskkill, ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
}

function collect(stream: NodeJS.ReadableStream | null): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream?.on("data", (chunk: Buffer) => {
    if (size >= MAX_OUTPUT_BYTES) return; // keep reading, so the child never blocks on a full pipe
    const kept = chunk.subarray(0, MAX_OUTPUT_BYTES - size);
    chunks.push(kept);
    size += kept.length;
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

export const exec: Exec = (program, args, opts) => {
  const child = start(program, args);
  if (typeof child === "string") return Promise.resolve({ code: null, stdout: "", stderr: child });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    let drain: NodeJS.Timeout | undefined;
    const finish = (code: number | null, failure?: string): void => {
      clearTimeout(timer);
      clearTimeout(drain);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code, stdout: stdout(), stderr: failure === undefined ? stderr() : `${stderr()}${failure}` });
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish(null, `timed out after ${timeoutMs} ms`);
    }, timeoutMs);
    child.once("error", (error) => finish(null, error.message));
    child.once("exit", (code) => {
      clearTimeout(timer);
      drain = setTimeout(() => finish(code), DRAIN_MS);
    });
    child.once("close", (code) => finish(code));
  });
};
