import { readCurrent, switchCurrent } from "../install/current-link.ts";
import { installLayout } from "../install/layout.ts";
import { pruneVersions } from "../install/prune-versions.ts";
import type { InitContext, InitStep, StepPlan } from "./contract.ts";

/* Points `current` at the version, then removes all but that one and the one before. */

async function plan({ paths, version }: InitContext): Promise<StepPlan> {
  const current = await readCurrent(installLayout(paths.home));
  if (current === version) return { state: "present", detail: `current is ${version}` };
  const from = current === null ? "" : ` (now ${current})`;
  return { state: "change", detail: `point current at ${version}${from}` };
}

async function apply({ paths, version, platform, print }: InitContext): Promise<void> {
  const layout = installLayout(paths.home);
  const previous = await readCurrent(layout);
  await switchCurrent(layout, version, { platform });
  const { skipped } = await pruneVersions(layout, previous === null ? [version] : [version, previous]);
  if (skipped.length > 0) print(`Could not remove ${skipped.join(", ")} (in use?); a later init will try again.`);
}

export const current: InitStep = { name: "current", plan, apply };
