import { realpath } from "node:fs/promises";
import { sep } from "node:path";
import { parseArgs } from "node:util";
import { exec, type Exec } from "../exec.ts";
import { UPGRADE_STEPS, type InitContext } from "../init-steps/index.ts";
import { unsupportedNodeMessage, unsupportedPlatformMessage } from "../init-steps/preflight.ts";
import { ownService } from "../init-steps/service-control.ts";
import { compareVersions } from "../install/compare-versions.ts";
import { readCurrent } from "../install/current-link.ts";
import { installLayout, type InstallLayout } from "../install/layout.ts";
import { inherit, latestVersion, npmCommand, PACKAGE_NAME } from "../npm.ts";
import { applySteps, messageOf, planSteps } from "../step-runner.ts";

/*
 * `facta upgrade [--force]`: from a newer package, installs it, switches `current` and restarts the
 * daemon; from the installed copy, runs the latest package with npx. Exit 0 done or nothing to do,
 * 1 failed (the version before is back), 2 usage or a refused downgrade.
 */

export interface UpgradeIo {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly env: NodeJS.ProcessEnv;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly createContext: (output: Pick<InitContext, "print" | "progress">) => Promise<InitContext>;
  /** Asks the npm registry. */
  readonly exec: Exec;
  /** Runs npx on this terminal. */
  readonly inherit: (program: string, args: readonly string[]) => Promise<number>;
}

async function isInstalledCopy(entryPath: string, { versionsDir }: InstallLayout): Promise<boolean> {
  try {
    return (await realpath(entryPath)).startsWith((await realpath(versionsDir)) + sep);
  } catch {
    return false;
  }
}

/** The installed copy cannot upgrade itself: the newer package does, run from npx's cache. */
async function runLatest(current: string, force: boolean, io: UpgradeIo): Promise<number> {
  const latest = await latestVersion(io.exec, io.platform, io.env);
  if (!force && compareVersions(latest, current) <= 0) {
    io.out(`already at ${current}`);
    return 0;
  }
  const args = ["--yes", `${PACKAGE_NAME}@latest`, "upgrade", ...(force ? ["--force"] : [])];
  const command = npmCommand(io.platform, io.env, "npx", args);
  return io.inherit(command.program, command.args);
}

/** Installs the running package over `current`. */
async function switchTo(ctx: InitContext, out: UpgradeIo["out"]): Promise<number> {
  // Only a service that is already installed is set up again: `--no-service` stays that way.
  const upgrade = { ...ctx, installService: (await ownService(ctx)) !== null };
  return applySteps(await planSteps(UPGRADE_STEPS, upgrade), upgrade, out);
}

async function upgrade(force: boolean, io: UpgradeIo): Promise<number> {
  const ctx = await io.createContext({ print: (text) => io.out(`  ${text}`), progress: null });
  const layout = installLayout(ctx.paths.home);
  const current = await readCurrent(layout);
  if (current === null) {
    io.err(`facta upgrade: Facta is not set up in ${ctx.paths.home}; run npx ${PACKAGE_NAME} init`);
    return 1;
  }
  if (await isInstalledCopy(ctx.entryPath, layout)) return runLatest(current, force, io);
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
  let force: boolean;
  try {
    const options = { force: { type: "boolean" } } as const;
    force = parseArgs({ args: [...args], options, allowPositionals: false, strict: true }).values.force === true;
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
    return await upgrade(force, io);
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
    createContext: async (output) => (await import("../wire.ts")).createInitContext(output),
    exec,
    inherit,
  });
}
