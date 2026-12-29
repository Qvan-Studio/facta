import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StatusReportJson, type StatusReport } from "../../../src/cli/status-schema.ts";
import { initFirstDevice, initOtherDevice } from "./init.ts";
import { connectMcp, type McpClient } from "./mcp-client.ts";
import { cacheModel, seedModel } from "./model-cache.ts";
import { exitOf, hasExited, isolatedEnv, start, stop, waitFor, type Started } from "./processes.ts";

/* One device: its own Facta home, keys, database and daemon process. */

const COMMAND_WITHIN_MS = 60_000;
const DAEMON_WITHIN_MS = 30_000;
const SYNC_INTERVAL_SECONDS = 1;

/** A status with its sync part, which only a running daemon gives. */
export interface SyncReport {
  readonly sync: NonNullable<StatusReport["sync"]>;
  readonly heads: NonNullable<StatusReport["heads"]>;
}

export interface Replica {
  readonly name: "A" | "B";
  readonly home: string;
  /** With `relay`, as the first device: makes the sync group and registers it there. */
  init(o: { readonly relay?: string }): Promise<void>;
  startDaemon(): Promise<void>;
  stopDaemon(): Promise<void>;
  /** The connection of this daemon's lifetime; `stopDaemon` closes it. */
  mcp(): Promise<McpClient>;
  /** Starts `facta <args>` from the installed copy. */
  start(args: readonly string[]): Started;
  /** The sync part of `facta status --json`; throws when no daemon answers. */
  status(): Promise<SyncReport>;
  /** What `status` last printed, without memory text. */
  lastStatus(): string;
  /** Kills the daemon, also one the shim started after ours died. */
  close(): Promise<void>;
}

/** The status lists the first words of the memories that wait to be sent. */
const withoutMemoryText = (report: StatusReport): string =>
  JSON.stringify(report, (key, value: unknown) => (key === "excerpt" || key === "scope" ? "(left out)" : value), 2);

async function syncEverySecond(home: string): Promise<void> {
  const file = join(home, "config.json");
  const config = JSON.parse(await readFile(file, "utf8")) as { sync?: object };
  await writeFile(file, JSON.stringify({ ...config, sync: { ...config.sync, intervalSeconds: SYNC_INTERVAL_SECONDS } }));
}

export async function createReplica(o: { readonly name: "A" | "B"; readonly root: string; readonly entry: string; readonly repo: string }): Promise<Replica> {
  const env = isolatedEnv(o.root, o.name);
  const home = join(o.root, o.name);
  const launcher = join(home, "current/bin/facta"); // what the service and the agent tools run
  await mkdir(env.HOME as string, { recursive: true });
  let daemon: Started | null = null;
  let mcp: McpClient | null = null;
  let last: StatusReport | null = null;

  const startFacta = (args: readonly string[]): Started => start(launcher, args, { env });

  async function report(): Promise<StatusReport> {
    const started = startFacta(["status", "--json"]);
    started.child.stdin?.end();
    const code = await exitOf(started, "facta status", COMMAND_WITHIN_MS);
    if (code !== 0) throw new Error(`facta status exited ${code}: ${started.output.stderr}`);
    last = StatusReportJson.parse(JSON.parse(started.output.stdout));
    return last;
  }

  async function closeMcp(): Promise<void> {
    await mcp?.close();
    mcp = null;
  }

  return {
    name: o.name,
    home,
    async init({ relay }) {
      await seedModel(join(home, "models"));
      const steps =
        relay === undefined
          ? await initOtherDevice({ entry: o.entry, env, args: [] })
          : await initFirstDevice({ entry: o.entry, env, args: ["--relay", relay] });
      if (!/^- service .*not set up by this run$/m.test(steps)) throw new Error(`init did not skip the service:\n${steps}`);
      await cacheModel(join(home, "models"));
      await syncEverySecond(home);
    },
    async startDaemon() {
      const started = startFacta(["daemon"]);
      daemon = started;
      await waitFor(`the daemon of ${o.name}`, DAEMON_WITHIN_MS, async () => {
        if (hasExited(started.child)) throw new Error(`the daemon of ${o.name} stopped: ${started.output.stderr}`);
        const { state, pid } = (await report()).daemon;
        return state === "running" && pid === started.child.pid;
      });
    },
    async stopDaemon() {
      await closeMcp(); // a shim would start a daemon of its own
      if (daemon !== null) await stop(daemon, `the daemon of ${o.name}`);
      daemon = null;
    },
    async mcp() {
      mcp ??= await connectMcp({ launcher, env, cwd: o.repo });
      return mcp;
    },
    start: startFacta,
    async status() {
      const { sync, heads, daemon: found, syncProblem } = await report();
      if (sync === undefined || heads === undefined) throw new Error(`${o.name} has no sync status: ${syncProblem ?? found.state}`);
      if (found.pid !== daemon?.child.pid) throw new Error(`${o.name} runs a daemon this test did not start`);
      return { sync, heads };
    },
    lastStatus: () => (last === null ? "none" : withoutMemoryText(last)),
    async close() {
      await closeMcp().catch(() => undefined);
      if (daemon !== null && !hasExited(daemon.child)) daemon.child.kill("SIGKILL");
      const left = await report().catch(() => null); // answered over this home's own socket
      if (left?.daemon.state === "running" && left.daemon.pid !== null) process.kill(left.daemon.pid, "SIGKILL");
    },
  };
}
