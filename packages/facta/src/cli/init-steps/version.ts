import { installVersion, isComplete } from "../install/copy-version.ts";
import { installLayout } from "../install/layout.ts";
import { findPackageSource } from "../install/package-source.ts";
import type { InitContext, InitStep, StepPlan } from "./contract.ts";
import { launcherOf } from "./launchers.ts";

/* Copies the running package to `versions/<v>`, which outlives the npx cache. */

async function plan({ paths, version, nodePath, nodeCopyFrom, nodeVersion }: InitContext): Promise<StepPlan> {
  const dir = installLayout(paths.home).versionDir(version);
  if (await isComplete(dir)) return { state: "present", detail: `${version} already installed` };
  if (nodeCopyFrom !== null) {
    return { state: "change", detail: `install Facta ${version} with its own Node ${nodeVersion} to ${dir}` };
  }
  const note = `Facta will use ${nodePath}. If you remove that Node, run init again.`;
  return { state: "change", detail: `install Facta ${version} to ${dir}`, notes: [note] };
}

async function apply(ctx: InitContext): Promise<void> {
  const { paths, nodePath, nodeCopyFrom, nodeVersion, platform, arch, exec } = ctx;
  await installVersion(
    {
      source: await findPackageSource(ctx.entryPath),
      layout: installLayout(paths.home),
      install: { factaHome: paths.home, nodePath, installedAt: new Date().toISOString() },
      launcher: launcherOf(ctx),
      node: nodeCopyFrom === null ? null : { from: nodeCopyFrom, version: nodeVersion },
    },
    { platform, arch, exec },
  );
}

export const version: InitStep = { name: "version", plan, apply };
