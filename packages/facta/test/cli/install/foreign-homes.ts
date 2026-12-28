import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installLayout } from "../../../src/cli/install/layout.ts";

/*
 * Homes whose `current` is not Facta's, and what `init` and `upgrade` must say about them. The
 * messages are written out here so that a test does not take them from the code it checks.
 */

const ADVICE = "Choose another folder with FACTA_HOME.";

export function linkMessage(home: string, target: string): string {
  return (
    `${installLayout(home).current} leads to ${target}, which is not a Facta version of this home, so ${home} ` +
    `may belong to another program. ${ADVICE} If the link is not needed, delete it and run this again.`
  );
}

export function notALinkMessage(home: string): string {
  return (
    `${installLayout(home).current} is not a link made by Facta, so ${home} may belong to another program. ` +
    `${ADVICE} If it is not needed, delete it and run this again.`
  );
}

/** Puts something at `current` of `home`, in place of what is there, and returns the message for it. */
export type Foreign = (home: string) => Promise<string>;

/** A link to `parts` of the home, a folder of another program's. */
const linkedTo = (...parts: string[]): Foreign => async (home) => {
  const { current } = installLayout(home);
  const target = join(home, ...parts);
  await mkdir(target, { recursive: true });
  await writeFile(join(target, "theirs"), "theirs");
  await rm(current, { recursive: true, force: true });
  await symlink(target, current, "junction");
  return linkMessage(home, target);
};

const realFolder: Foreign = async (home) => {
  const { current } = installLayout(home);
  await rm(current, { recursive: true, force: true });
  await mkdir(current, { recursive: true });
  await writeFile(join(current, "theirs"), "theirs");
  return notALinkMessage(home);
};

const file: Foreign = async (home) => {
  const { current } = installLayout(home);
  await rm(current, { recursive: true, force: true });
  await mkdir(home, { recursive: true });
  await writeFile(current, "theirs");
  return notALinkMessage(home);
};

export const FOREIGN: readonly (readonly [string, Foreign])[] = [
  ["a link to releases/42", linkedTo("releases", "42")],
  ["a link to a lower version of another program's", linkedTo("versions", "0.0.0")],
  ["a link to a higher version of another program's", linkedTo("versions", "3.12.1")],
  ["a link to versions/lts", linkedTo("versions", "lts")],
  ["a real folder", realFolder],
  ["a file", file],
];
