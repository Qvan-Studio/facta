import { lstat, readdir, stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { extractionEnabled, loadConfig } from "../home/config.ts";
import { readDaemonInfo } from "../home/daemon-info.ts";
import type { FactaPaths } from "../home/paths.ts";
import { DaemonResultError, type DaemonClient } from "../ipc/client.ts";
import type { MemoryCounts } from "../ipc/methods.ts";
import { FACTA_VERSION } from "../ipc/version.ts";
import {
  claudePaths,
  detectClaudeCode,
  hasFactaHooks,
  matchesClaudeMcp,
  planHooks,
  readClaudeMcp,
  type ClaudeMcpServer,
} from "./agents/claude-code.ts";
import { codexConfigPath, detectCodex, readCodexMcp } from "./agents/codex.ts";
import { DAEMON_PROBE_MS, openDaemon, within } from "./daemon-probe.ts";
import { compareVersions, isVersion } from "./install/compare-versions.ts";
import { isComplete, readInstallJson } from "./install/copy-version.ts";
import { readCurrent } from "./install/current-link.ts";
import { installLayout, type InstallLayout } from "./install/layout.ts";
import type { ServiceManager } from "./service/types.ts";
import type { AgentState, StatusReport } from "./status-schema.ts";

/*
 * Gathering what `facta status` shows. It reads only: nothing is created, and no daemon is started.
 */

export interface StatusFacts {
  readonly paths: FactaPaths;
  readonly env: NodeJS.ProcessEnv;
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
  /** What an install made now would register; used when none is recorded. */
  readonly nodePath: string;
  /** Null on a platform without a service manager. */
  readonly service: ServiceManager | null;
}

type Daemon = StatusReport["daemon"];
interface DaemonFacts {
  readonly daemon: Daemon;
  readonly memories: MemoryCounts | null;
  readonly extraction?: StatusReport["extraction"];
  readonly sync?: Pick<StatusReport, "sync" | "heads" | "syncProblem">;
}

/** Longer than the probe: forks are reduced from the whole op log. */
const SYNC_STATUS_MS = 5_000;

type SyncAnswer = NonNullable<StatusReport["sync"]>;
type Seen = "sync.forksSeen" | "sync.ignoredSeen";

/** Sent only now that the answer is here. Should it fail, they show as new once more. */
async function acknowledge(client: DaemonClient, method: Seen, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await within(client.call(method, { ids }), SYNC_STATUS_MS).catch(() => undefined);
}

async function acknowledgeShown(client: DaemonClient, { forks, ignoredAfterResync }: SyncAnswer): Promise<void> {
  const unseenForks = forks.filter((fork) => !fork.seen).map((fork) => fork.demotedId);
  await acknowledge(client, "sync.forksSeen", unseenForks);
  const unseenIgnored = ignoredAfterResync.filter((entry) => !entry.seen).map((entry) => entry.opId);
  await acknowledge(client, "sync.ignoredSeen", unseenIgnored);
}

/** An older daemon, or one that cannot read its keys, answers the rest and not this. */
async function syncFacts(client: DaemonClient, markSeen: boolean): Promise<NonNullable<DaemonFacts["sync"]>> {
  try {
    const reply = await within(client.call("sync.status", {}), SYNC_STATUS_MS);
    if (markSeen) await acknowledgeShown(client, reply.sync);
    return reply;
  } catch (error) {
    return { syncProblem: messageOf(error) };
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What daemon.json says, for a daemon that cannot say it itself. */
async function fromFile(paths: FactaPaths, state: Daemon["state"], problem?: string): Promise<DaemonFacts> {
  const info = state === "not_running" ? null : await readDaemonInfo(paths);
  const daemon: Daemon = {
    state,
    pid: info?.pid ?? null,
    httpPort: info?.httpPort ?? null,
    daemonVersion: info?.daemonVersion ?? null,
    protocolVersion: info?.protocolVersion ?? null,
    startedAt: info?.startedAt ?? null,
    embedBacklog: null,
    log: paths.daemonLog,
    ...(problem === undefined ? {} : { problem }),
  };
  return { daemon, memories: null };
}

/** The handshake and the call share one time budget. */
async function daemonFacts(paths: FactaPaths, markSeen: boolean): Promise<DaemonFacts> {
  const deadline = Date.now() + DAEMON_PROBE_MS;
  let client: DaemonClient | null = null;
  try {
    client = await openDaemon(paths, DAEMON_PROBE_MS);
    if (client === null) return await fromFile(paths, "not_running");
    const status = await within(client.call("daemon.status", {}), Math.max(0, deadline - Date.now()));
    const { memories, deviceId: _deviceId, extraction, ...rest } = status;
    const facts = {
      daemon: { state: "running" as const, ...rest, log: paths.daemonLog },
      memories,
      sync: await syncFacts(client, markSeen),
    };
    return extraction === undefined ? facts : { ...facts, extraction };
  } catch (error) {
    if (error instanceof DaemonResultError) return fromFile(paths, "other_version");
    return fromFile(paths, "unresponsive", messageOf(error));
  } finally {
    client?.close();
  }
}

async function completeVersions(layout: InstallLayout): Promise<string[]> {
  const names = await readdir(layout.versionsDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const complete: string[] = [];
  for (const name of names.filter(isVersion)) {
    if (await isComplete(layout.versionDir(name))) complete.push(name);
  }
  return complete.sort(compareVersions);
}

async function installFacts(layout: InstallLayout): Promise<StatusReport["install"]> {
  const current = await readCurrent(layout);
  const install = current === null ? null : await readInstallJson(layout.versionDir(current));
  const nodePath = install?.nodePath ?? null;
  const nodePathExists =
    nodePath === null ? null : await stat(nodePath).then((info) => info.isFile(), () => false);
  return { current, versions: await completeVersions(layout), nodePath, nodePathExists };
}

async function claudeMcpState(stateFile: string, server: ClaudeMcpServer): Promise<AgentState> {
  const current = await readClaudeMcp(stateFile);
  if (current.state === "absent") return "not registered";
  if (current.state === "unknown") return "unknown";
  return matchesClaudeMcp(current, server) ? "registered" : "outdated";
}

async function claudeHooksState(facts: StatusFacts, settingsFile: string, server: ClaudeMcpServer): Promise<AgentState> {
  try {
    const includeStop = extractionEnabled(await loadConfig(facts.paths));
    const options = { ...server, settingsFile, includeStop };
    if ((await planHooks(options)) === "present") return "registered";
    return (await hasFactaHooks(options)) ? "outdated" : "not registered";
  } catch {
    return "unknown"; // settings.json or config.json cannot be read
  }
}

async function claudeFacts(facts: StatusFacts, server: ClaudeMcpServer): Promise<StatusReport["agents"]["claudeCode"]> {
  const install = await detectClaudeCode(facts.env, facts.userHome, facts.platform);
  if (install.state === "absent") return { mcp: "not installed", hooks: "not installed" };
  const { settingsFile, stateFile } = claudePaths(facts.env, facts.userHome);
  return { mcp: await claudeMcpState(stateFile, server), hooks: await claudeHooksState(facts, settingsFile, server) };
}

async function codexFacts(facts: StatusFacts, { nodePath, entry }: ClaudeMcpServer): Promise<StatusReport["agents"]["codex"]> {
  if (!(await detectCodex(facts.env, facts.userHome))) return { mcp: "not installed" };
  try {
    const current = await readCodexMcp(codexConfigPath(facts.env, facts.userHome));
    if (current.state === "absent") return { mcp: "not registered" };
    const same = current.command === nodePath && isDeepStrictEqual(current.args, [entry, "mcp", "--agent", "codex"]);
    return { mcp: same ? "registered" : "outdated" };
  } catch {
    return { mcp: "unknown" };
  }
}

async function serviceFacts(service: ServiceManager | null): Promise<StatusReport["service"]> {
  if (service === null) return { kind: "none", state: "not-installed", definitionPath: null };
  const state = await service.state().catch(() => "unavailable" as const);
  return { kind: service.kind, state, definitionPath: service.definitionPath() };
}

/** `markSeen`: the forks in this report count as seen from the next one on. */
export async function gatherStatus(facts: StatusFacts, { markSeen = false } = {}): Promise<StatusReport> {
  const { paths } = facts;
  const layout = installLayout(paths.home);
  const install = await installFacts(layout);
  const server = { nodePath: install.nodePath ?? facts.nodePath, entry: layout.entry };
  const setUp = await lstat(paths.token).then(
    () => true,
    () => false,
  );
  const { daemon, memories, extraction, sync } = await daemonFacts(paths, markSeen);
  return {
    cliVersion: FACTA_VERSION,
    home: paths.home,
    setUp,
    daemon,
    install,
    memories,
    service: await serviceFacts(facts.service),
    ...(extraction === undefined ? {} : { extraction }),
    ...sync,
    agents: { claudeCode: await claudeFacts(facts, server), codex: await codexFacts(facts, server) },
  };
}
