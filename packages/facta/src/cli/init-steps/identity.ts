import { lstat } from "node:fs/promises";
import { loadOrCreateDeviceIdentity } from "../../home/identity.ts";
import type { InitContext, InitStep, StepPlan } from "./contract.ts";

/* The device signing key and sync group id. An existing key file is never rewritten. */

/** Only looks for the file: loading it would create `keys/`. The daemon checks what is in it. */
async function plan({ paths }: InitContext): Promise<StepPlan> {
  const exists = await lstat(paths.deviceKeys).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  return exists
    ? { state: "present", detail: "already present" }
    : { state: "change", detail: `create the device key in ${paths.keysDir}` };
}

async function apply({ paths }: InitContext): Promise<void> {
  await loadOrCreateDeviceIdentity(paths);
}

export const identity: InitStep = { name: "identity", plan, apply };
