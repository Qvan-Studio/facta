import { lstat } from "node:fs/promises";
import { FactaConfigSchema, loadConfig } from "../../home/config.ts";
import { writeFileAtomic } from "../../home/secure-fs.ts";
import type { InitContext, InitStep, StepPlan } from "./contract.ts";

/* config.json, written with the defaults only when there is none. */

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );

async function plan({ paths }: InitContext): Promise<StepPlan> {
  if (!(await exists(paths.config))) return { state: "change", detail: `write ${paths.config}` };
  await loadConfig(paths); // an invalid file stops init here, before anything is changed
  return { state: "present", detail: "already present" };
}

async function apply({ paths }: InitContext): Promise<void> {
  if (await exists(paths.config)) return;
  await writeFileAtomic(paths.config, `${JSON.stringify(FactaConfigSchema.parse({}), null, 2)}\n`);
}

export const config: InitStep = { name: "config", plan, apply };
