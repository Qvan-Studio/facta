import { spawn, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";
import { systemProgram } from "./system-program.ts";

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

export interface WorkingContext {
  readonly cwd?: string;
  /** The whole environment of the child; this process's when not given. */
  readonly env?: NodeJS.ProcessEnv;
}

export type Exec = (program: string, args: readonly string[], opts?: WorkingContext & { timeoutMs?: number }) => Promise<ExecResult>;

export interface SpawnPlan {
  readonly program: string;
  readonly args: string[];
  readonly options: WorkingContext & { readonly windowsVerbatimArguments?: boolean };
}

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

/**
 * What to hand to `spawn`, or why it cannot be. Node refuses to spawn batch files without a shell,
 * so those go through cmd.exe, which is told not to look in the current directory for what they
 * start by name (npm's shims start `node` that way).
 */
export function spawnPlan(
  platform: NodeJS.Platform,
  program: string,
  args: readonly string[],
  { cwd, env }: WorkingContext,
  host: NodeJS.ProcessEnv = process.env,
): SpawnPlan | string {
  const context = { ...(cwd === undefined ? {} : { cwd }), ...(env === undefined ? {} : { env }) };
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(program)) return { program, args: [...args], options: context };
  const line = cmdCommandLine(program, args);
  if (line === null) return 'cannot pass an argument containing " % ^ ! or a line break to a .cmd file';
  const comSpec = host.ComSpec !== undefined && win32.isAbsolute(host.ComSpec) ? host.ComSpec : systemProgram("cmd.exe", host);
  return {
    program: comSpec,
    args: ["/d", "/s", "/c", line],
    options: { ...context, env: { ...(env ?? host), NoDefaultCurrentDirectoryInExePath: "1" }, windowsVerbatimArguments: true },
  };
}

function start(program: string, args: readonly string[], context: WorkingContext): ChildProcess | string {
  try {
    const plan = spawnPlan(process.platform, program, args, context);
    if (typeof plan === "string") return plan;
    return spawn(plan.program, plan.args, { ...plan.options, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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
  const taskkill = systemProgram("taskkill.exe", process.env);
  spawn(taskkill, ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
}

function collect(stream: NodeJS.ReadableStream | null): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream?.on("data", (chunk: Buffer) => {
    // Past the limit this keeps nothing, but still reads: the child must not block on a full pipe.
    const kept = chunk.subarray(0, MAX_OUTPUT_BYTES - size);
    chunks.push(kept);
    size += kept.length;
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

export const exec: Exec = (program, args, opts) => {
  const child = start(program, args, opts ?? {});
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
