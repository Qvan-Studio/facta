import { lstat, readlink, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { claudePaths, planHooksRemoval } from "../agents/claude-code.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "../init-steps/contract.ts";
import { isVersion } from "../install/compare-versions.ts";
import { installLayout, type InstallLayout } from "../install/layout.ts";
import { isFactaVersion, isLeftoverOf, listDirectories, pruneVersions, type PruneResult } from "../install/prune-versions.ts";
import { npxForHome } from "../npx-for-home.ts";
import { factaLinks } from "./current-links.ts";
import { answers, lingeringPid } from "./daemon-check.ts";
import { cleanCommand, otherProfiles } from "./other-profiles.ts";
import { ownsScript } from "./own.ts";
import { serviceName } from "./service.ts";

/* The installed copies: `current`, then `versions/`. Only what Facta made: see prune-versions.ts. */

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";

/** Null when there is nothing at `path`. Never follows a link. */
const lookAt = (path: string) =>
  lstat(path).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });

async function holdsFactaVersion({ versionsDir }: InstallLayout): Promise<boolean> {
  const names = (await listDirectories(versionsDir)).filter(isVersion);
  return (await Promise.all(names.map((name) => isFactaVersion(join(versionsDir, name))))).includes(true);
}

/** Whether `versions/` holds anything this step removes, or has to tell about. */
async function hasVersions(layout: InstallLayout): Promise<boolean> {
  const info = await lookAt(layout.versionsDir);
  if (info === null) return false;
  if (await holdsFactaVersion(layout)) return true;
  if (info.isSymbolicLink()) return false;
  return (await listDirectories(layout.versionsDir)).some((name) => isLeftoverOf(name, isVersion));
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  const layout = installLayout(ctx.paths.home);
  if ((await factaLinks(ctx.paths.home)).length === 0 && !(await hasVersions(layout))) {
    return { state: "present", detail: "nothing installed" };
  }
  return { state: "change", detail: `remove the installed programs in ${layout.versionsDir}` };
}

async function hooksElsewhere(ctx: InitContext): Promise<string | null> {
  const { holding } = await otherProfiles(ctx);
  return holding.length === 0 ? null : `the hooks in ${holding.map((profile) => profile.settingsFile).join(", ")}`;
}

async function hookLeft(ctx: InitContext): Promise<string | null> {
  const { settingsFile } = claudePaths(ctx.env, ctx.userHome);
  try {
    return (await planHooksRemoval(settingsFile, ownsScript(ctx))).own ? `the hooks in ${settingsFile}` : null;
  } catch {
    return `whatever is in ${settingsFile}, which cannot be read`;
  }
}

/** A daemon that no longer answers, or cannot without its token, is known by the pid in `daemon.json`. */
async function runningDaemon(ctx: InitContext): Promise<string | null> {
  if (await answers(ctx)) return "a running daemon";
  const pid = await lingeringPid(ctx);
  return pid === null ? null : `process ${pid}, named in ${ctx.paths.daemonInfo}`;
}

/**
 * Looked at again right before deleting. A hook whose program is gone fails on every prompt, and a
 * service whose program is gone restarts for ever.
 */
async function stillPointing(ctx: InitContext): Promise<string[]> {
  const { service } = ctx;
  const registered = service !== null && (await service.registration()) !== "none";
  return [
    registered ? serviceName(service) : null,
    await runningDaemon(ctx),
    await hookLeft(ctx),
    await hooksElsewhere(ctx),
  ].filter((left) => left !== null);
}

/** Windows removes a junction as a directory; neither call follows the link. */
const removeLink = ({ platform }: InitContext, path: string): Promise<void> =>
  platform === "win32" && process.platform === "win32" ? rmdir(path) : unlink(path);

const NOTHING: PruneResult = { removed: [], skipped: [], recent: [] };

/** A `versions/` that is a link: the link goes, what it leads to stays. */
async function removeVersionsLink(ctx: InitContext, layout: InstallLayout): Promise<void> {
  if (!(await holdsFactaVersion(layout))) return;
  const target = await readlink(layout.versionsDir);
  await removeLink(ctx, layout.versionsDir);
  ctx.print(`${layout.versionsDir} was a link. The programs in ${target} were not deleted.`);
}

/** `plan` does not count an empty `versions/`: it goes only with something else, as alone it may be anyone's. */
async function removeVersions(ctx: InitContext, layout: InstallLayout): Promise<PruneResult> {
  const info = await lookAt(layout.versionsDir);
  if (info === null) return NOTHING;
  if (info.isSymbolicLink()) {
    await removeVersionsLink(ctx, layout);
    return NOTHING;
  }
  const result = await pruneVersions(layout, []);
  await rmdir(layout.versionsDir).catch((error: unknown) => {
    if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(errorCode(error))) throw error;
  });
  return result;
}

/** The command for each other profile is here too: a failed `claude-code` step prints no notes. */
async function byHand(ctx: InitContext): Promise<string> {
  const { holding } = await otherProfiles(ctx);
  return [
    `Remove what is named there, then run this again: ${npxForHome(ctx, "uninstall")}`,
    ...holding.map((profile) => `  To clean ${profile.settingsFile}: ${cleanCommand(ctx, profile)}`),
  ].join("\n");
}

async function apply(ctx: InitContext): Promise<void> {
  const left = await stillPointing(ctx);
  if (left.length > 0) {
    throw new StepFailure(
      `Kept the program files, which are still used by ${left.join(" and ")}.`,
      await byHand(ctx),
    );
  }
  const layout = installLayout(ctx.paths.home);
  for (const link of await factaLinks(ctx.paths.home)) await removeLink(ctx, link);
  const { skipped, recent } = await removeVersions(ctx, layout);
  const paths = (names: string[]): string => names.map((name) => join(layout.versionsDir, name)).join(", ");
  if (recent.length > 0) {
    ctx.print(`Kept ${paths(recent)}: an install may still be running. If none is, delete them by hand.`);
  }
  if (skipped.length === 0) return;
  const manual = `Delete ${paths(skipped)} by hand.`;
  // Windows cannot rename the folder of the running node.exe, which may be this one.
  if (ctx.platform !== "win32") throw new StepFailure(`Could not remove ${skipped.join(", ")}.`, manual);
  ctx.print(`Could not remove a version that is in use. ${manual}`);
}

export const programs: InitStep = { name: "programs", plan, apply };
