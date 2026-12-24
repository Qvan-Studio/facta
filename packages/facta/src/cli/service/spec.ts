import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { sanitizePipeUser, type FactaPaths } from "../../home/paths.ts";
import type { ServiceSpec } from "./types.ts";

export const LAUNCHD_LABEL = "io.github.qvan-studio.facta";
export const SYSTEMD_UNIT = "facta.service";
const TASK_HASH_CHARS = 8;

/**
 * The Windows task of this user, in the root folder: task names are shared by the whole machine, and
 * a folder another account made may refuse this one. The hash keeps apart the names that the
 * replaced characters would merge.
 */
export function taskName(username: string): string {
  const hash = createHash("sha256").update(username.toLowerCase()).digest("hex").slice(0, TASK_HASH_CHARS);
  return `\\Facta-${sanitizePipeUser(username)}-${hash}`;
}

/** The launcher reached through `current`, never the npx cache. Windows: a logon task must not keep a console. */
export function serviceSpec(platform: NodeJS.Platform, paths: Pick<FactaPaths, "home" | "logsDir">): ServiceSpec {
  const windows = platform === "win32";
  const { join } = windows ? win32 : posix;
  return {
    // The Windows task is named after the user instead: `taskName`.
    label: platform === "darwin" ? LAUNCHD_LABEL : "facta",
    // Joined for the platform of the spec, not of this machine: the tests render all three anywhere.
    program: join(paths.home, "current", "bin", windows ? "facta.cmd" : "facta"),
    args: windows ? ["daemon", "--detach"] : ["daemon"],
    env: { FACTA_HOME: paths.home },
    logDir: paths.logsDir,
  };
}
