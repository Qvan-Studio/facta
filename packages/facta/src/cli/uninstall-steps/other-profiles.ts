import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { npxCommand } from "../../home/npx-command.ts";
import { claudePaths, planHooksRemoval } from "../agents/claude-code.ts";
import type { InitContext } from "../init-steps/contract.ts";
import { withVariable } from "../shell-word.ts";
import { ownsScript } from "./own.ts";
import { realPathOf } from "./real-path.ts";

/*
 * Claude Code profiles other than the one `CLAUDE_CONFIG_DIR` names: one per folder, and the shell
 * that runs `uninstall` may name another than `init`'s did. They are only read; each is cleaned by
 * a run of its own.
 */

const PROFILE_PREFIX = ".claude";

interface Profile {
  readonly dir: string;
  readonly settingsFile: string;
  /** Claude Code's own `~/.claude`, used with `CLAUDE_CONFIG_DIR` unset. */
  readonly isDefault: boolean;
}

export interface OtherProfiles {
  /** Those with a hook of this home. */
  readonly holding: readonly Profile[];
  /** Settings files that could not be read: taken to hold none. */
  readonly unread: readonly string[];
}

const isFolder = (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );

/** Every `.claude*` folder in the user's home. */
async function profilesIn(userHome: string): Promise<Profile[]> {
  const names = await readdir(userHome).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const profiles: Profile[] = [];
  // The default first, so that another name of it counts as it.
  for (const name of names.filter((name) => name.startsWith(PROFILE_PREFIX)).sort()) {
    const dir = join(userHome, name);
    if (!(await isFolder(dir))) continue;
    profiles.push({ dir, settingsFile: join(dir, "settings.json"), isDefault: name === PROFILE_PREFIX });
  }
  return profiles;
}

export async function otherProfiles(ctx: InitContext): Promise<OtherProfiles> {
  const seen = new Set([await realPathOf(claudePaths(ctx.env, ctx.userHome).settingsFile)]);
  const holding: Profile[] = [];
  const unread: string[] = [];
  for (const profile of await profilesIn(ctx.userHome)) {
    const real = await realPathOf(profile.settingsFile);
    if (seen.has(real)) continue;
    seen.add(real);
    try {
      if ((await planHooksRemoval(profile.settingsFile, ownsScript(ctx))).own) holding.push(profile);
    } catch {
      unread.push(profile.settingsFile);
    }
  }
  return { holding, unread };
}

function cleanCommand({ dir, isDefault }: Profile, platform: NodeJS.Platform): string {
  return withVariable("CLAUDE_CONFIG_DIR", isDefault ? null : dir, npxCommand("uninstall"), platform);
}

export async function otherProfileNotes(ctx: InitContext): Promise<string[]> {
  const { holding, unread } = await otherProfiles(ctx);
  return [
    ...holding.map(
      (profile) =>
        `${profile.settingsFile}, another Claude Code profile, holds hooks of this home too. ` +
        `To clean it: ${cleanCommand(profile, ctx.platform)}`,
    ),
    ...unread.map((file) => `Could not read ${file}, another profile; it is taken to hold no hook of this home.`),
  ];
}
