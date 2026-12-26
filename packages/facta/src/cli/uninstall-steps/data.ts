import { lstat, readdir, readlink, rm, rmdir } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { dataNames, RELAY_DIR, type DataNames } from "../../home/data-files.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "../init-steps/contract.ts";
import { installLayout } from "../install/layout.ts";
import { npxForHome } from "../npx-for-home.ts";
import { factaLinks } from "./current-links.ts";
import { answers, lingeringPid } from "./daemon-check.ts";
import { realPathOf } from "./real-path.ts";

/*
 * `--purge`: the memories, keys, settings, logs and model. Known names only, never the home as a
 * whole: `FACTA_HOME` can point anywhere.
 */

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";

const lookAt = (path: string) =>
  lstat(path).catch((error: unknown) => {
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error))) return null;
    throw error;
  });

const namesIn = (dir: string): Promise<string[]> =>
  readdir(dir).catch((error: unknown) => {
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error))) return [];
    throw error;
  });

interface Entry {
  readonly path: string;
  /** A folder that is Facta's as a whole. */
  readonly whole: boolean;
}

/** What of Facta's is there. A link counts, whatever it leads to. */
async function present(names: DataNames, home: string): Promise<Entry[]> {
  const temps: string[] = [];
  for (const dir of [home, ...names.sharedDirs]) {
    temps.push(...(await namesIn(dir)).filter((name) => names.isTemp(dir, name)).map((name) => join(dir, name)));
  }
  const listed = [
    ...names.dirs.map((path) => ({ path, whole: true })),
    ...[...names.files, ...temps].map((path) => ({ path, whole: false })),
  ];
  const found = await Promise.all(listed.map(async (entry) => ((await lookAt(entry.path)) === null ? null : entry)));
  return found.filter((entry) => entry !== null);
}

/** What the user keeps in the home, or in it for a relay. */
async function stays(home: string): Promise<string[]> {
  const names = await namesIn(home);
  const relay = names.includes(RELAY_DIR) ? [`${join(home, RELAY_DIR)}/ holds the data of \`facta relay\` and stays.`] : [];
  const others = names.filter((name) => name !== RELAY_DIR);
  const rest = others.length === 0 ? [] : [`${home} stays: it still holds ${others.join(", ")}.`];
  return [...relay, ...rest];
}

/** Whether `dir` is `inner` or a folder above it. */
async function holds(dir: string, inner: string): Promise<boolean> {
  const way = relative(await realPathOf(dir), await realPathOf(inner));
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/**
 * Names such as `logs/` and `models/` are anyone's: `FACTA_HOME=~` must not cost the user theirs.
 * The database or the device key say that the folder is Facta's.
 */
async function assertFactaHome({ paths, userHome }: InitContext): Promise<void> {
  const { home, db, deviceKeys } = paths;
  const manual = "Check FACTA_HOME, which names that folder. If Facta's files really are there, delete them by hand.";
  if (await holds(home, userHome)) {
    throw new StepFailure(`${home} is your home folder or holds it, so nothing in it is deleted.`, manual);
  }
  if ((await lookAt(db)) === null && (await lookAt(deviceKeys)) === null) {
    const missing = `it holds no ${basename(db)} and no keys/${basename(deviceKeys)}`;
    throw new StepFailure(`${home} does not look like a Facta home (${missing}), so nothing in it is deleted.`, manual);
  }
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  const { paths } = ctx;
  if ((await present(dataNames(paths), paths.home)).length === 0) {
    return { state: "present", detail: "nothing to delete", notes: await stays(paths.home) };
  }
  await assertFactaHome(ctx);
  return { state: "change", detail: `delete the memories, keys, settings, logs and model in ${paths.home}` };
}

/** A link is removed as a link, so the user is told that what it leads to is still there. */
async function remove({ path, whole }: Entry, print: InitContext["print"]): Promise<void> {
  const info = await lookAt(path);
  if (info?.isSymbolicLink()) {
    const target = await readlink(path);
    await rm(path, { force: true });
    print(`${basename(path)} was a link. ${target} was not deleted.`);
    return;
  }
  await rm(path, { force: true, recursive: whole });
}

/** Only when it is empty. */
const removeIfEmpty = (dir: string): Promise<void> =>
  rmdir(dir).catch((error: unknown) => {
    // ENOTDIR: a home that is a link stays the user's link.
    if (!["ENOTEMPTY", "EEXIST", "ENOENT", "ENOTDIR"].includes(errorCode(error))) throw error;
  });

/** The database of a daemon, or of a program that was kept, is never deleted under it. */
async function assertUnused(ctx: InitContext): Promise<void> {
  const again = npxForHome(ctx, "uninstall --purge");
  const pid = await lingeringPid(ctx);
  if (pid !== null || (await answers(ctx))) {
    const info = ctx.paths.daemonInfo;
    const who = pid === null ? "A daemon" : `Process ${pid}, named in ${info},`;
    throw new StepFailure(
      `${who} may still have the database open, so the data stays.`,
      `Stop the Facta daemon (delete ${info} if none runs), then run: ${again}`,
    );
  }
  // A `current` that is not Facta's stays, and is no reason to keep the data.
  if ((await factaLinks(ctx.paths.home)).includes(installLayout(ctx.paths.home).current)) {
    throw new StepFailure("The program files are still there, so the data stays.", `To try again, run: ${again}`);
  }
}

/** Removes what it can, and returns what it could not. */
async function removeEach(entries: readonly Entry[], print: InitContext["print"]): Promise<string[]> {
  const failed: string[] = [];
  for (const entry of entries) {
    await remove(entry, print).catch((error: unknown) => {
      failed.push(`${entry.path} (${errorCode(error)})`);
    });
  }
  return failed;
}

async function apply(ctx: InitContext): Promise<void> {
  await assertUnused(ctx);
  const { paths, print } = ctx;
  const names = dataNames(paths);
  const found = await present(names, paths.home);
  await assertFactaHome(ctx);
  // What makes this a Facta home goes last, and only after the rest: a purge cut short can run again.
  const last = [paths.db, paths.keysDir];
  const failed = await removeEach(found.filter((entry) => !last.includes(entry.path)), print);
  for (const path of last) {
    const entry = found.find((candidate) => candidate.path === path);
    if (failed.length === 0 && entry !== undefined) failed.push(...(await removeEach([entry], print)));
  }
  for (const dir of names.sharedDirs) await removeIfEmpty(dir);
  // A link is left: on Windows `rmdir` would remove a junction whatever it leads to.
  const { versionsDir } = installLayout(paths.home);
  if ((await lookAt(versionsDir))?.isDirectory()) await removeIfEmpty(versionsDir);
  if (failed.length > 0) {
    throw new StepFailure(`Could not delete ${failed.join(", ")}.`, `Delete them by hand, or run: ${npxForHome(ctx, "uninstall --purge")}`);
  }
  await removeIfEmpty(paths.home);
  for (const note of await stays(paths.home)) ctx.print(note);
}

export const data: InitStep = { name: "data", plan, apply };
