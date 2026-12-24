import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { INSTALL_JSON_FILE, nodeIn } from "../../home/install-paths.ts";
import { writeFileAtomic } from "../../home/secure-fs.ts";
import { isComplete, readInstallJson, writeLauncher } from "../install/copy-version.ts";
import { renderLauncher, type Launcher } from "../install/launchers.ts";
import { installLayout } from "../install/layout.ts";
import type { InitContext, InitStep, StepPlan } from "./contract.ts";

/*
 * Repairs an installed version whose launcher or install.json no longer matches, e.g. after the user
 * moved to another Node. A new version gets both from the `version` step.
 */

/** The launcher `init` writes; the `version` step renders a new version's with this too. */
export function launcherOf({ platform, nodePath, paths, userHome }: InitContext): Launcher {
  const ownNode = nodePath === nodeIn(installLayout(paths.home).current, platform);
  return renderLauncher({ platform, nodePath, factaHome: paths.home, userProfile: userHome, ownNode });
}

const readText = (path: string): Promise<string | null> => readFile(path, "utf8").catch(() => null);

async function matches(ctx: InitContext, dir: string): Promise<boolean> {
  const { name, content } = launcherOf(ctx);
  const install = await readInstallJson(dir);
  if (install?.nodePath !== ctx.nodePath || install.factaHome !== ctx.paths.home) return false;
  return (await readText(join(dir, "bin", name))) === content;
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  const dir = installLayout(ctx.paths.home).versionDir(ctx.version);
  if (!(await isComplete(dir))) return { state: "present", detail: "written with the version" };
  return (await matches(ctx, dir))
    ? { state: "present", detail: "up to date" }
    : { state: "change", detail: `update the launcher for ${ctx.nodePath}` };
}

async function apply(ctx: InitContext): Promise<void> {
  const dir = installLayout(ctx.paths.home).versionDir(ctx.version);
  await writeLauncher(dir, launcherOf(ctx));
  const old = await readInstallJson(dir);
  const info = {
    ...(old ?? { version: ctx.version, installedAt: new Date().toISOString(), sourceKind: "hoisted" }),
    factaHome: ctx.paths.home,
    nodePath: ctx.nodePath,
  };
  await writeFileAtomic(join(dir, INSTALL_JSON_FILE), `${JSON.stringify(info, null, 2)}\n`, 0o644);
}

export const launchers: InitStep = { name: "launchers", plan, apply };
