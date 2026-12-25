import { parseArgs } from "node:util";
import { loadConfig } from "../home/config.ts";
import { factaPaths } from "../home/paths.ts";
import type { MethodName, SyncPreview } from "../ipc/methods.ts";
import { openDaemon } from "./daemon-probe.ts";
import { printable } from "./printable.ts";

/*
 * `facta push`, `facta pull [--dry-run]` and `facta sync [--resync]`: one cycle each, run by the daemon. They
 * never open the database: a second writer would race the daemon's loop. Exit 0 done, 1 failed or
 * a conflict, 2 usage.
 */

export type SyncCommand = "push" | "pull" | "sync";

const METHOD_OF = { push: "sync.push", pull: "sync.pull", sync: "sync.run" } as const;

export interface SyncCommandIo {
  readonly relayConfigured: () => Promise<boolean>;
  /** Null when no daemon is listening. */
  readonly connect: () => Promise<{
    call(method: MethodName, params: { dryRun?: boolean; resync?: boolean }): Promise<unknown>;
    close(): void;
  } | null>;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

// `facta status` never starts it: the MCP server of an agent tool does, and the installed service.
const NOT_RUNNING = "Facta daemon is not running. Start an agent tool, or install the service with: facta init";
const NO_RELAY = "no relay configured; run facta init --relay <url>";

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface Flags {
  readonly dryRun: boolean;
  readonly resync: boolean;
}

/** The one flag each command takes. */
const FLAG_OF: Readonly<Record<SyncCommand, string | null>> = { push: null, pull: "dry-run", sync: "resync" };

function parseFlags(command: SyncCommand, args: readonly string[]): Flags {
  const flag = FLAG_OF[command];
  const options = flag === null ? {} : { [flag]: { type: "boolean" as const } };
  const { values } = parseArgs({ args: [...args], options, allowPositionals: false, strict: true });
  return { dryRun: values["dry-run"] === true, resync: values["resync"] === true };
}

function printPreview({ preview = [], previewOmitted = 0, pulled, held, rejected }: SyncPreview, out: SyncCommandIo["out"]): void {
  for (const { opType, scope, excerpt, deviceId } of preview) {
    const what = [opType, scope, excerpt === null ? null : `"${printable(excerpt)}"`].filter((part) => part !== null);
    out(`${printable(what.join("  "))}  from ${deviceId.slice(0, 8)}`);
  }
  if (previewOmitted > 0) out(`and ${previewOmitted} more`);
  out(`would pull ${pulled}, held ${held}, rejected ${rejected} (nothing was applied)`);
}

async function ask(command: SyncCommand, { dryRun, resync }: Flags, io: SyncCommandIo): Promise<number> {
  const fail = (message: string): number => (io.err(`facta ${command}: ${message}`), 1);
  if (!(await io.relayConfigured())) return fail(NO_RELAY);
  const daemon = await io.connect();
  if (daemon === null) return fail(NOT_RUNNING);
  try {
    const params = { ...(dryRun ? { dryRun } : {}), ...(resync ? { resync } : {}) };
    const reply = (await daemon.call(METHOD_OF[command], params)) as SyncPreview;
    if (dryRun) {
      printPreview(reply, io.out);
      return 0;
    }
    const { pushed, pulled, held, rejected, conflicts } = reply;
    io.out(`pushed ${pushed}, pulled ${pulled}, held ${held}, rejected ${rejected}`);
    return conflicts === 0 ? 0 : fail(`${conflicts} conflict: the relay has another version of an op; see facta status`);
  } finally {
    daemon.close();
  }
}

export async function runSyncCommand(command: SyncCommand, args: readonly string[], io: SyncCommandIo): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(command, args);
  } catch (error) {
    io.err(`facta ${command}: ${messageOf(error)}`);
    return 2;
  }
  try {
    return await ask(command, flags, io);
  } catch (error) {
    io.err(`facta ${command}: ${messageOf(error)}`);
    return 1;
  }
}

export function runFromTerminal(command: SyncCommand, args: readonly string[]): Promise<number> {
  return runSyncCommand(command, args, {
    relayConfigured: async () => (await loadConfig(factaPaths())).relay !== null,
    connect: async () => openDaemon(factaPaths()),
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
  });
}
