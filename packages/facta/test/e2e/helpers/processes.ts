import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

/*
 * The temporary directory everything runs in, and every process the sync E2E starts. Each process gets an environment built
 * from nothing, so none can reach the developer's own Facta, agent settings or service manager:
 * HOME, FACTA_HOME, CLAUDE_CONFIG_DIR and CODEX_HOME are inside the root, and PATH holds only decoys.
 */

const POLL_MS = 100;
const EXIT_WITHIN_MS = 20_000;
/** The programs that could reach a service manager. Each decoy fails and leaves a line in `decoys.log`. */
const SERVICE_PROGRAMS = ["launchctl", "systemctl", "loginctl", "schtasks", "schtasks.exe"];

export interface World {
  /** Short: a Unix socket path must stay under about 100 bytes. */
  readonly root: string;
  readonly decoyLog: string;
  /** Kills what still runs and removes the root. */
  destroy(): Promise<void>;
}

const running = new Set<ChildProcess>();

export async function waitFor(what: string, timeoutMs: number, done: () => boolean | Promise<boolean>, pollMs = POLL_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export const hasExited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

export async function createWorld(): Promise<World> {
  if (process.platform === "win32") throw new Error("the two-replica sync E2E runs on Linux and macOS");
  const root = await realpath(await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), "fe-")));
  const decoyLog = join(root, "decoys.log");
  await mkdir(join(root, "bin"));
  for (const program of SERVICE_PROGRAMS) {
    await writeFile(join(root, "bin", program), `#!/bin/sh\necho "${program} $*" >> '${decoyLog}'\nexit 1\n`);
    await chmod(join(root, "bin", program), 0o755);
  }
  return {
    root,
    decoyLog,
    async destroy() {
      for (const child of running) child.kill("SIGKILL");
      await waitFor("the last processes to end", EXIT_WITHIN_MS, () => running.size === 0).finally(() =>
        rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
      );
    },
  };
}

/** The whole environment of a Facta process of `name`, whose Facta home is `<root>/<name>`. */
export function isolatedEnv(root: string, name: string): Record<string, string> {
  const user = join(root, `${name}-user`);
  return {
    HOME: user,
    FACTA_HOME: join(root, name),
    CLAUDE_CONFIG_DIR: join(user, ".claude"),
    CODEX_HOME: join(user, ".codex"),
    XDG_CONFIG_HOME: join(user, ".config"),
    PATH: join(root, "bin"),
    TMPDIR: root,
    TERM: "xterm",
  };
}

/** Throws rather than start a program that could see the developer's own home or service manager. */
function assertIsolated(env: Readonly<Record<string, string>>): void {
  const inside = ["HOME", "FACTA_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME", "PATH"];
  const root = env.TMPDIR ?? "";
  const outside = inside.filter((key) => root === "" || !(env[key] ?? "").startsWith(root + sep) || (env[key] ?? "").includes(":"));
  if (outside.length > 0) throw new Error(`refusing to start Facta: ${outside.join(", ")} not inside the test's directory`);
}

export interface Started {
  readonly child: ChildProcess;
  readonly output: { stdout: string; stderr: string };
}

/** Starts a Facta process, or one that will run Facta. Its output is kept in memory only. */
export function start(program: string, args: readonly string[], { env }: { readonly env: Readonly<Record<string, string>> }): Started {
  assertIsolated(env);
  const child = spawn(program, args, { cwd: env.TMPDIR, env: { ...env }, stdio: ["pipe", "pipe", "pipe"] });
  running.add(child);
  child.once("close", () => running.delete(child));
  child.once("error", () => running.delete(child));
  child.stdin.on("error", () => undefined); // it may exit without reading
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) {
    child[name].setEncoding("utf8").on("data", (chunk: string) => void (output[name] += chunk));
  }
  return { child, output };
}

/** The exit code, once its output has ended too. */
export function exitOf({ child }: Started, what: string, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${what} did not exit within ${timeoutMs} ms`));
    }, timeoutMs);
    const done = (settle: () => void): void => {
      clearTimeout(timer);
      settle();
    };
    child.once("error", (error) => done(() => reject(error)));
    child.once("close", (code) => done(() => resolve(code)));
  });
}

/**
 * Shows that a bare name does run a decoy and that the decoy leaves its line: without that, a missing `decoys.log` proves
 * nothing. Never by its full path or with another PATH, which would test something else.
 */
export async function checkDecoys({ root, decoyLog }: World): Promise<void> {
  const env = isolatedEnv(root, "decoy-check");
  await exitOf(start("loginctl", ["decoy-check"], { env }), "the decoy", EXIT_WITHIN_MS);
  const logged = await readFile(decoyLog, "utf8").catch(() => "");
  if (logged !== "loginctl decoy-check\n") throw new Error("a decoy started by its bare name left no line in decoys.log");
  await rm(decoyLog);
}

/** SIGTERM, and exit code 0: both the daemon and the relay stop cleanly. */
export async function stop(started: Started, what: string): Promise<void> {
  if (hasExited(started.child)) throw new Error(`${what} was not running any more: ${started.output.stderr}`);
  const exited = exitOf(started, what, EXIT_WITHIN_MS);
  started.child.kill("SIGTERM");
  const code = await exited;
  if (code !== 0) throw new Error(`${what} exited ${code} on SIGTERM: ${started.output.stderr}`);
}
