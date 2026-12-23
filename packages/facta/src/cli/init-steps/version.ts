import { installVersion, isComplete } from "../install/copy-version.ts";
import { renderLauncher } from "../install/launchers.ts";
import { installLayout } from "../install/layout.ts";
import { findPackageSource } from "../install/package-source.ts";
import type { InitContext, InitStep, StepPlan } from "./contract.ts";

/* Copies the running package to `versions/<v>`, which outlives the npx cache. */

async function plan({ paths, version }: InitContext): Promise<StepPlan> {
  const dir = installLayout(paths.home).versionDir(version);
  return (await isComplete(dir))
    ? { state: "present", detail: `${version} already installed` }
    : { state: "change", detail: `install Facta ${version} to ${dir}` };
}

async function apply(ctx: InitContext): Promise<void> {
  const { paths, nodePath, platform, arch } = ctx;
  await installVersion(
    {
      source: await findPackageSource(ctx.entryPath),
      layout: installLayout(paths.home),
      install: { factaHome: paths.home, nodePath, installedAt: new Date().toISOString() },
      launcher: renderLauncher({ platform, nodePath, factaHome: paths.home, userProfile: ctx.userHome }),
    },
    { platform, arch },
  );
}

export const version: InitStep = { name: "version", plan, apply };
