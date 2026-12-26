import { lstat, readdir, readlink, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { claudePaths, planHooksRemoval } from "../agents/claude-code.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "../init-steps/contract.ts";
import { isVersion } from "../install/compare-versions.ts";
import { installLayout, type InstallLayout } from "../install/layout.ts";
import { pruneVersions, TEMP_MARK } from "../install/prune-versions.ts";
import { answers } from "./daemon-check.ts";
import { otherProfiles } from "./other-profiles.ts";
import { ownsScript } from "./own.ts";

/* The installed copies: `current`, then `versions/`. */

const CURRENT_TEMP = `current${TEMP_MARK}`;

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";

/** Null when there is nothing at `path`. Never follows a link. */
const lookAt = (path: string) =>
  lstat(path).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });

const namesIn = (dir: string): Promise<string[]> =>
  readdir(dir).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  });

/** `current` and what a killed switch left beside it: only the links. */
async function currentLinks({ paths }: InitContext): Promise<string[]> {
  const names = (await namesIn(paths.home)).filter((name) => name === "current" || name.startsWith(CURRENT_TEMP));
  const links = await Promise.all(
    names.map(async (name) => ((await lookAt(join(paths.home, name)))?.isSymbolicLink() ? join(paths.home, name) : null)),
  );
  return links.filter((path) => path !== null);
}

/** Whether `versions/` still holds anything this step removes. */
async function hasVersions({ versionsDir }: InstallLayout): Promise<boolean> {
  const info = await lookAt(versionsDir);
  if (info === null) return false;
  if (info.isSymbolicLink()) return true;
  const names = await namesIn(versionsDir);
  return names.length === 0 || names.some((name) => isVersion(name) || name.includes(TEMP_MARK));
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  const layout = installLayout(ctx.paths.home);
  if ((await currentLinks(ctx)).length === 0 && !(await hasVersions(layout))) {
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

/**
 * Looked at again right before deleting. A hook whose program is gone fails on every prompt, and a
 * service whose program is gone restarts for ever.
 */
async function stillPointing(ctx: InitContext): Promise<string[]> {
  const { service } = ctx;
  const registered = service !== null && (await service.registration()) !== "none";
  return [
    registered ? `the service at ${service.definitionPath()}` : null,
    (await answers(ctx)) ? "a running daemon" : null,
    await hookLeft(ctx),
    await hooksElsewhere(ctx),
  ].filter((left) => left !== null);
}

/** Windows removes a junction as a directory; neither call follows the link. */
const removeLink = ({ platform }: InitContext, path: string): Promise<void> =>
  platform === "win32" && process.platform === "win32" ? rmdir(path) : unlink(path);

/** Versions under their own rename-then-remove; returns the names that stayed against our will. */
async function removeVersions(ctx: InitContext, layout: InstallLayout): Promise<string[]> {
  const info = await lookAt(layout.versionsDir);
  if (info === null) return [];
  if (info.isSymbolicLink()) {
    const target = await readlink(layout.versionsDir);
    await removeLink(ctx, layout.versionsDir);
    ctx.print(`${layout.versionsDir} was a link. The programs in ${target} were not deleted.`);
    return [];
  }
  const { skipped } = await pruneVersions(layout, []);
  await rmdir(layout.versionsDir).catch((error: unknown) => {
    if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(errorCode(error))) throw error;
  });
  return skipped;
}

async function apply(ctx: InitContext): Promise<void> {
  const left = await stillPointing(ctx);
  if (left.length > 0) {
    throw new StepFailure(
      `Kept the program files, which are still used by ${left.join(" and ")}.`,
      "Remove what is named there, then run facta uninstall again.",
    );
  }
  const layout = installLayout(ctx.paths.home);
  for (const link of await currentLinks(ctx)) await removeLink(ctx, link);
  const skipped = await removeVersions(ctx, layout);
  if (skipped.length === 0) return;
  const folders = skipped.map((name) => join(layout.versionsDir, name)).join(", ");
  const manual = `Delete ${folders} by hand.`;
  // Windows cannot rename the folder of the running node.exe, which may be this one.
  if (ctx.platform !== "win32") throw new StepFailure(`Could not remove ${skipped.join(", ")}.`, manual);
  ctx.print(`Could not remove a version that is in use. ${manual}`);
}

export const programs: InitStep = { name: "programs", plan, apply };
