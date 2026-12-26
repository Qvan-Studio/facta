import { lstat, readdir, readlink, rm, rmdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { dataNames, RELAY_DIR, type DataNames } from "../../home/data-files.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "../init-steps/contract.ts";
import { installLayout } from "../install/layout.ts";
import { answers, lingeringPid } from "./daemon-check.ts";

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

async function plan({ paths }: InitContext): Promise<StepPlan> {
  if ((await present(dataNames(paths), paths.home)).length === 0) {
    return { state: "present", detail: "nothing to delete", notes: await stays(paths.home) };
  }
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
  const pid = await lingeringPid(ctx);
  if (pid !== null || (await answers(ctx))) {
    const info = ctx.paths.daemonInfo;
    const who = pid === null ? "A daemon" : `Process ${pid}, named in ${info},`;
    throw new StepFailure(
      `${who} may still have the database open, so the data stays.`,
      `Stop the Facta daemon (delete ${info} if none runs), then run facta uninstall --purge again.`,
    );
  }
  if ((await lookAt(installLayout(ctx.paths.home).current)) !== null) {
    throw new StepFailure("The program files are still there, so the data stays.", "Run facta uninstall --purge again.");
  }
}

async function apply(ctx: InitContext): Promise<void> {
  await assertUnused(ctx);
  const names = dataNames(ctx.paths);
  const failed: string[] = [];
  for (const entry of await present(names, ctx.paths.home)) {
    await remove(entry, ctx.print).catch((error: unknown) => {
      failed.push(`${entry.path} (${errorCode(error)})`);
    });
  }
  for (const dir of names.sharedDirs) await removeIfEmpty(dir);
  if (failed.length > 0) {
    throw new StepFailure(`Could not delete ${failed.join(", ")}.`, "Delete them by hand.");
  }
  await removeIfEmpty(ctx.paths.home);
  for (const note of await stays(ctx.paths.home)) ctx.print(note);
}

export const data: InitStep = { name: "data", plan, apply };
