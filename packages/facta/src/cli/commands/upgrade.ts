import { realpath } from "node:fs/promises";
import { sep } from "node:path";
import { parseArgs } from "node:util";
import { npxCommand, PACKAGE_NAME } from "../../home/npx-command.ts";
import { exec, type Exec } from "../exec.ts";
import { UPGRADE_STEPS, type InitContext } from "../init-steps/index.ts";
import { unsupportedNodeMessage, unsupportedPlatformMessage } from "../init-steps/preflight.ts";
import { ownService } from "../init-steps/service-control.ts";
import { compareVersions } from "../install/compare-versions.ts";
import { readCurrent } from "../install/current-link.ts";
import { foreignCurrentMessage } from "../install/foreign-current.ts";
import { installLayout, type InstallLayout } from "../install/layout.ts";
import { inherit, latestVersion, npmCommand, type NpmCommand } from "../npm.ts";
import { applySteps, messageOf, planSteps } from "../step-runner.ts";

/*
 * `facta upgrade [--force] [--system-node]`: from a newer package, installs it, switches `current` and restarts the
 * daemon; from the installed copy, runs the latest package with npx. Exit 0 done or nothing to do,
 * 1 failed (the version before is back), 2 usage or a refused downgrade.
 */

export interface UpgradeIo {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly env: NodeJS.ProcessEnv;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly createContext: (
    output: Pick<InitContext, "print" | "progress">,
    options: { readonly systemNode: boolean },
  ) => Promise<InitContext>;
  /** Asks the npm registry. */
  readonly exec: Exec;
  /** Runs npx on this terminal. */
  readonly inherit: (program: string, args: readonly string[], options: NpmCommand["options"]) => Promise<number>;
}

interface Flags {
  readonly force: boolean;
  /** As for `init`; an upgrade does not remember it from the version before. */
  readonly systemNode: boolean;
}

function parseFlags(args: readonly string[]): Flags {
  const boolean = { type: "boolean" } as const;
  const options = { force: boolean, "system-node": boolean };
  const { values } = parseArgs({ args: [...args], options, allowPositionals: false, strict: true });
  return { force: values.force === true, systemNode: values["system-node"] === true };
}

async function isInstalledCopy(entryPath: string, { versionsDir }: InstallLayout): Promise<boolean> {
  try {
    return (await realpath(entryPath)).startsWith((await realpath(versionsDir)) + sep);
  } catch {
    return false;
  }
}

/** The installed copy cannot upgrade itself: the newer package does, run from npx's cache. */
async function runLatest(current: string, home: string, { force, systemNode }: Flags, io: UpgradeIo): Promise<number> {
  const where = { platform: io.platform, env: io.env, home };
  const latest = await latestVersion(io.exec, where);
  if (!force && compareVersions(latest, current) <= 0) {
    io.out(`already at ${current}`);
    return 0;
  }
  const flags = [...(force ? ["--force"] : []), ...(systemNode ? ["--system-node"] : [])];
  const args = ["--yes", "--ignore-scripts", `${PACKAGE_NAME}@latest`, "upgrade", ...flags];
  const command = await npmCommand(where, "npx", args);
  return io.inherit(command.program, command.args, command.options);
}

/** Installs the running package over `current`. */
async function switchTo(ctx: InitContext, out: UpgradeIo["out"]): Promise<number> {
  // Only a service that is already installed is set up again: `--no-service` stays that way.
  const upgrade = { ...ctx, installService: (await ownService(ctx)) !== null };
  return applySteps(await planSteps(UPGRADE_STEPS, upgrade), upgrade, out);
}

async function upgrade(flags: Flags, io: UpgradeIo): Promise<number> {
  const { force, systemNode } = flags;
  const ctx = await io.createContext({ print: (text) => io.out(`  ${text}`), progress: null }, { systemNode });
  const layout = installLayout(ctx.paths.home);
  // `upgrade` has no preflight step, and another program's link must not be read as a version.
  const foreign = await foreignCurrentMessage(layout);
  if (foreign !== null) {
    io.err(`facta upgrade: ${foreign}`);
    return 1;
  }
  const current = await readCurrent(layout);
  if (current === null) {
    io.err(`facta upgrade: Facta is not set up in ${ctx.paths.home}; run ${npxCommand("init")}`);
    return 1;
  }
  if (await isInstalledCopy(ctx.entryPath, layout)) return runLatest(current, ctx.paths.home, flags, io);
  const order = compareVersions(ctx.version, current);
  if (order === 0) {
    io.out(`already at ${current}`);
    return 0;
  }
  if (order < 0 && !force) {
    io.err(`facta upgrade: refusing to downgrade ${current} → ${ctx.version}; pass --force`);
    return 2;
  }
  return switchTo(ctx, io.out);
}

export async function runUpgrade(args: readonly string[], io: UpgradeIo): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(args);
  } catch (error) {
    io.err(`facta upgrade: ${messageOf(error)}`);
    return 2;
  }
  const unsupported = unsupportedPlatformMessage(io.platform, io.arch) ?? unsupportedNodeMessage(process.versions.node);
  if (unsupported !== null) {
    io.err(unsupported);
    return 1;
  }
  try {
    return await upgrade(flags, io);
  } catch (error) {
    io.err(`facta upgrade: ${messageOf(error)}`);
    return 1;
  }
}

export function run(args: readonly string[]): Promise<number> {
  return runUpgrade(args, {
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
    createContext: async (output, options) => (await import("../wire.ts")).createInitContext(output, options),
    exec,
    inherit,
  });
}
