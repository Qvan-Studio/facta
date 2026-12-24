import { posix, win32 } from "node:path";
import type { FactaPaths } from "../../home/paths.ts";
import type { ServiceSpec } from "./types.ts";

export const LAUNCHD_LABEL = "io.github.qvan-studio.facta";
export const SYSTEMD_UNIT = "facta.service";
export const TASK_NAME = "\\Facta\\Daemon";

const LABELS: Partial<Record<NodeJS.Platform, string>> = { darwin: LAUNCHD_LABEL, linux: "facta", win32: TASK_NAME };

/** The launcher reached through `current`, never the npx cache. Windows: a logon task must not keep a console. */
export function serviceSpec(platform: NodeJS.Platform, paths: Pick<FactaPaths, "home" | "logsDir">): ServiceSpec {
  const windows = platform === "win32";
  const { join } = windows ? win32 : posix;
  return {
    label: LABELS[platform] ?? "facta",
    // Joined for the platform of the spec, not of this machine: the tests render all three anywhere.
    program: join(paths.home, "current", "bin", windows ? "facta.cmd" : "facta"),
    args: windows ? ["daemon", "--detach"] : ["daemon"],
    env: { FACTA_HOME: paths.home },
    logDir: paths.logsDir,
  };
}
