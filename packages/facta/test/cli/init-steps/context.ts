import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach } from "vitest";
import type { Exec, ExecResult } from "../../../src/cli/exec.ts";
import { INIT_STEPS, type InitContext, type InitStep, type StepPlan } from "../../../src/cli/init-steps/index.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { factaPaths } from "../../../src/home/paths.ts";
import { FACTA_VERSION } from "../../../src/ipc/version.ts";
import { ENTRY, factaPkg, pkg, writeTree } from "../install/fake-tree.ts";

/*
 * An InitContext over a temporary directory: the real file system and the real steps, with a fake
 * `claude`, model and daemon. Nothing here reads the developer's own home.
 */

export interface FakeWorld {
  readonly root: string;
  readonly userHome: string;
  readonly ctx: InitContext;
  readonly claudeCalls: string[][];
  readonly printed: string[];
  /** Change these to steer the fakes. */
  readonly fake: {
    claudeVersion: ExecResult;
    addFails: boolean;
    modelPresent: boolean;
    modelError: Error | null;
    daemonVersion: string | null;
    daemonError: Error | null;
    shutdowns: number;
    shutdownError: Error | null;
    /** What starting Facta's copy of Node answers. */
    nodeCheck: ExecResult;
  };
}

export interface WorldOptions {
  /** Agent tools to have "installed". Default: both. */
  readonly claude?: "cli" | "no-cli" | "absent";
  readonly codex?: boolean;
}

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
const failed = (stderr: string): ExecResult => ({ code: 1, stdout: "", stderr });

/** Behaves like `claude mcp add|remove` on the state file in `userHome`. */
function fakeExec(userHome: string, calls: string[][], fake: FakeWorld["fake"]): Exec {
  const stateFile = join(userHome, ".claude.json");
  return async (_program, args) => {
    if (args[0] === "-p") return fake.nodeCheck; // not a `claude` call
    calls.push([...args]);
    if (args[0] === "--version") return fake.claudeVersion;
    const state = JSON.parse(await readFile(stateFile, "utf8").catch(() => "{}")) as { mcpServers?: Record<string, unknown> };
    const servers = state.mcpServers ?? {};
    if (args[1] === "remove") {
      if (servers.facta === undefined) return failed('No MCP server named "facta" in user scope');
      delete servers.facta;
    } else {
      if (fake.addFails) return failed("could not add");
      if (servers.facta !== undefined) return failed("MCP server facta already exists in user config");
      const [command, ...rest] = args.slice(args.indexOf("--") + 1);
      servers.facta = { type: "stdio", command, args: rest, env: {} };
    }
    await writeFile(stateFile, JSON.stringify({ ...state, mcpServers: servers }));
    return ok();
  };
}

const roots: string[] = [];

export function useWorlds(): (options?: WorldOptions) => Promise<FakeWorld> {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });
  return makeWorld;
}

async function installAgents(root: string, userHome: string, { claude = "cli", codex = true }: WorldOptions): Promise<void> {
  if (claude !== "absent") await mkdir(join(userHome, ".claude"));
  if (claude === "cli") {
    const program = join(root, "bin", process.platform === "win32" ? "claude.cmd" : "claude");
    await writeFile(program, ""); // only looked up: the fake exec answers
    await chmod(program, 0o755);
  }
  if (codex) await mkdir(join(userHome, ".codex"));
}

async function makeWorld(options: WorldOptions = {}): Promise<FakeWorld> {
  const root = await mkdtemp(join(tmpdir(), "f-"));
  roots.push(root);
  const userHome = join(root, "u");
  await mkdir(userHome);
  await mkdir(join(root, "bin"));
  await installAgents(root, userHome, options);
  await writeTree(join(root, "pkg"), {
    ...factaPkg({ version: FACTA_VERSION, dependencies: { a: "1" } }),
    ...pkg("node_modules/a"),
  });
  // Not the default ~/.facta: on Windows that home's pipe name has no suffix, so every test would share it.
  const env = { HOME: userHome, USERPROFILE: userHome, FACTA_HOME: join(userHome, "fh"), PATH: join(root, "bin") };
  const paths = factaPaths(env);
  const claudeCalls: string[][] = [];
  const printed: string[] = [];
  const fake: FakeWorld["fake"] = {
    claudeVersion: ok("2.1.357 (Claude Code)\n"),
    addFails: false,
    modelPresent: false,
    modelError: null,
    daemonVersion: null,
    daemonError: null,
    shutdowns: 0,
    shutdownError: null,
    nodeCheck: ok(`${process.versions.node}\n`),
  };
  const ctx: InitContext = {
    paths,
    env,
    userHome,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.versions.node,
    nodePath: process.execPath,
    nodeCopyFrom: null,
    entryPath: join(root, "pkg", ENTRY),
    factaEntry: installLayout(paths.home).entry,
    version: FACTA_VERSION,
    exec: fakeExec(userHome, claudeCalls, fake),
    model: {
      check: () => Promise.resolve(fake.modelPresent ? "ok" : "missing"),
      ensure: async (onProgress) => {
        if (fake.modelError !== null) throw fake.modelError;
        onProgress?.({ file: "model.onnx", receivedBytes: 1, totalBytes: 2 });
        fake.modelPresent = true;
      },
    },
    daemon: {
      version: () => (fake.daemonError === null ? Promise.resolve(fake.daemonVersion) : Promise.reject(fake.daemonError)),
      shutdown: () => {
        fake.shutdowns += 1;
        if (fake.shutdownError !== null) return Promise.reject(fake.shutdownError);
        fake.daemonVersion = null;
        return Promise.resolve();
      },
    },
    print: (line) => printed.push(line),
    progress: null,
  };
  return { root, userHome, ctx, claudeCalls, printed, fake };
}

export function step(name: string): InitStep {
  const found = INIT_STEPS.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`no step named ${name}`);
  return found;
}

/** Plans the step and applies a change, as `init --yes` does. */
export async function runStep(name: string, ctx: InitContext): Promise<StepPlan> {
  const next = await step(name).plan(ctx);
  if (next.state === "change") await step(name).apply(ctx);
  return next;
}

/** Every file, link and directory under `root` with what a rewrite would change. */
export async function snapshot(root: string, { directories = true } = {}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string): Promise<void> => {
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const info = await lstat(path);
      if (basename(path) === "logs") continue;
      if (directories || !info.isDirectory()) out[path] = `${info.ino} ${info.isDirectory() ? "" : info.mtimeMs}`;
      if (info.isDirectory()) await walk(path);
    }
  };
  await walk(root);
  return out;
}
