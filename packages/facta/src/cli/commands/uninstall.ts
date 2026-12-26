import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { RELAY_DIR } from "../../home/data-files.ts";
import { npxForHome } from "../npx-for-home.ts";
import type { InitContext } from "../init-steps/index.ts";
import { unsupportedNodeMessage, unsupportedPlatformMessage } from "../init-steps/preflight.ts";
import { terminalPrompt } from "../prompts/terminal.ts";
import { PromptClosedError } from "../prompts/recovery-phrase.ts";
import { applySteps, line, messageOf, planSteps, type Planned } from "../step-runner.ts";
import { uninstallSteps } from "../uninstall-steps/index.ts";

/*
 * `facta uninstall [--yes] [--purge]`: every step's plan, one question, then the applies. Without
 * `--purge` the data stays. Exit 0 done or nothing to do, 1 a step failed, 2 usage or not confirmed.
 *
 * The programs deleted here may be the ones that are running, so everything is loaded before the
 * first step is applied: nothing on this path may `import()` later.
 */

/** Whether the other devices of a sync group trust this one. */
export type SyncDevice =
  | { readonly kind: "none" }
  | { readonly kind: "group"; readonly deviceId: string }
  | { readonly kind: "unknown" };

export interface UninstallContext extends InitContext {
  /** Read from the key file; changes nothing. */
  readonly syncDevice: () => SyncDevice;
}

export interface UninstallIo {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** Whether a question can be asked. */
  readonly isTTY: boolean;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** One line of input; null when it closed or the user interrupted. */
  readonly ask: (question: string) => Promise<string | null>;
  readonly createContext: (output: Pick<InitContext, "print" | "progress">) => Promise<UninstallContext>;
}

interface Flags {
  readonly yes: boolean;
  readonly purge: boolean;
}

const PURGE_WORD = "delete";
/** As `facta device list` shows ids. */
const SHORT_ID = 8;

type KeyFile = { readonly state: { readonly deviceId: string; readonly recovery: unknown } } | null;

/** A key file that cannot be read counts as "maybe": the warning costs nothing. */
export function syncDeviceOf(peek: () => KeyFile): SyncDevice {
  try {
    const state = peek()?.state;
    if (state === undefined || state.recovery === null) return { kind: "none" };
    return { kind: "group", deviceId: state.deviceId };
  } catch {
    return { kind: "unknown" };
  }
}

const ONLY_DEVICE =
  "If this is the only device, the memories can only come back with the recovery phrase and a relay that has them.";

function groupWarning(device: SyncDevice): string[] {
  if (device.kind === "none") return [];
  if (device.kind === "unknown") {
    const how = 'run "facta device list" on one of them, then "facta device remove <name|id-prefix>"';
    return [`This device may be in a sync group (its key file cannot be read). If it is, the other devices still trust it: ${how}.`, ONLY_DEVICE];
  }
  const id = device.deviceId.slice(0, SHORT_ID);
  // An id is base64url and may start with "-", which would read as a flag.
  const target = id.startsWith("-") ? `-- ${id}` : id;
  return [
    `This device is in a sync group, and the other devices still trust this one. Run "facta device remove ${target}" on one of them.`,
    ONLY_DEVICE,
  ];
}

const purgeWarning = (device: SyncDevice): string =>
  ["Deleting the memories and keys cannot be undone.", ...groupWarning(device)].join("\n");

async function confirmed(purging: boolean, io: UninstallIo): Promise<boolean> {
  if (purging) return (await io.ask(`Type "${PURGE_WORD}" to delete them: `))?.trim() === PURGE_WORD;
  return /^y(es)?$/i.test((await io.ask("Remove these? [y/N] "))?.trim() ?? "");
}

const changesOf = (planned: readonly Planned[]): Planned[] =>
  planned.filter((item) => "plan" in item && item.plan.state === "change");

const isThere = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

async function ending(ctx: InitContext, purge: boolean): Promise<string | null> {
  const { home, db, deviceKeys } = ctx.paths;
  const backups = "the .facta-backup copies beside your agent settings";
  if (purge) return `\nLeft as they are: ${backups}, a relay's data in ${join(home, RELAY_DIR)}, and files that are not Facta's.`;
  // What says that a folder holds Facta's data, as `--purge` reads it.
  if (!(await isThere(db)) && !(await isThere(deviceKeys))) return null;
  return [
    `\nKept in ${home}: the memories, keys, settings, logs and model. So are ${backups}.`,
    `${npxForHome(ctx, "init")} brings Facta back with them.`,
    `To delete them too: ${npxForHome(ctx, "uninstall --purge")}`,
  ].join("\n");
}

async function runSteps({ yes, purge }: Flags, io: UninstallIo): Promise<number> {
  const ctx = await io.createContext({ print: (text) => io.out(`  ${text}`), progress: null });
  const planned = await planSteps(uninstallSteps(purge), ctx);
  const changes = changesOf(planned);
  if (changes.length > 0) {
    const listed = changes.map((item) => ("plan" in item ? line("change", item.step.name, item.plan.detail) : ""));
    io.out(["facta uninstall will:", ...listed].join("\n"));
    const purging = changes.some((item) => item.step.name === "data");
    if (purging) io.out(purgeWarning(ctx.syncDevice()));
    if (!yes && !(await confirmed(purging, io))) {
      io.err("Nothing was changed.");
      return 2;
    }
  }
  const code = await applySteps(planned, ctx, io.out);
  const last = code === 0 ? await ending(ctx, purge) : null;
  if (last !== null) io.out(last);
  return code;
}

export async function runUninstall(args: readonly string[], io: UninstallIo): Promise<number> {
  let flags: Flags;
  try {
    const boolean = { type: "boolean" } as const;
    const options = { yes: boolean, purge: boolean };
    const { values } = parseArgs({ args: [...args], options, allowPositionals: false, strict: true });
    flags = { yes: values.yes === true, purge: values.purge === true };
  } catch (error) {
    io.err(`facta uninstall: ${messageOf(error)}`);
    return 2;
  }
  const unsupported = unsupportedPlatformMessage(io.platform, io.arch) ?? unsupportedNodeMessage(process.versions.node);
  if (unsupported !== null) {
    io.err(unsupported);
    return 1;
  }
  if (!flags.yes && !io.isTTY) {
    io.err("facta uninstall: run again with --yes to continue non-interactively");
    return 2;
  }
  try {
    return await runSteps(flags, io);
  } catch (error) {
    io.err(`facta uninstall: ${messageOf(error)}`);
    return 1;
  }
}

async function askLine(question: string): Promise<string | null> {
  try {
    return await terminalPrompt(process.stdin, process.stdout).ask(question);
  } catch (error) {
    if (error instanceof PromptClosedError) return null;
    throw error;
  }
}

export function run(args: readonly string[]): Promise<number> {
  return runUninstall(args, {
    platform: process.platform,
    arch: process.arch,
    isTTY: process.stdin.isTTY === true,
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
    ask: askLine,
    createContext: async (output) => {
      const wire = await import("../wire.ts");
      const ctx = await wire.createInitContext(output);
      return { ...ctx, syncDevice: () => syncDeviceOf(() => wire.peekKeys(ctx.paths.home)) };
    },
  });
}
