import { askFirstDevice, CLEAR_SCREEN, confirmPhrase, PromptClosedError } from "../prompts/recovery-phrase.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "./contract.ts";

/*
 * The sync keys of a first device: a recovery phrase shown once and confirmed. It extends the key
 * file that `identity` creates, so it runs after it. Without a terminal it does nothing.
 */

const NOTICE = 'Sync keys not created: run "facta init" in a terminal to set up sync.';
const EXISTS = "Sync keys already exist.";
const NOT_CONFIRMED = "Recovery phrase not confirmed; sync keys were not created.";
const JOIN = 'To add this device to an existing group, run "facta pair" on a device in the group, then "facta join <code>" here.';

async function plan({ sync, prompt }: InitContext): Promise<StepPlan> {
  const status = await sync.status();
  if (status === "ready") return { state: "present", detail: EXISTS };
  if (status === "needs-repair") return { state: "change", detail: "restore the first sync ops from the key file" };
  if (!prompt.isInteractive) return { state: "skipped", detail: "no terminal", manual: NOTICE, notes: [NOTICE] };
  // Printed as the plan and again as the result, so it has to hold for either answer.
  return { state: "change", detail: "ask whether this is your first device, and create sync keys if it is" };
}

async function repair({ sync, print }: InitContext): Promise<void> {
  print(EXISTS);
  if (await sync.repair()) print("Re-appended the missing bootstrap ops from the key file.");
}

async function createKeys({ sync, prompt }: InitContext): Promise<void> {
  if (!(await askFirstDevice(prompt))) {
    prompt.write(`${JOIN}\n`);
    return;
  }
  await sync.draft(async (draft) => {
    if (!(await confirmPhrase(prompt, draft))) {
      throw new StepFailure(NOT_CONFIRMED, 'Run "facta init" again to get a new phrase.');
    }
    await draft.commit();
    prompt.write(CLEAR_SCREEN);
  });
}

async function apply(ctx: InitContext): Promise<void> {
  if ((await ctx.sync.status()) !== "none") return repair(ctx);
  try {
    await createKeys(ctx);
  } catch (error) {
    // Ctrl-C or Ctrl-D means stop: a plain error ends init instead of going on to the next step.
    if (error instanceof PromptClosedError) throw new Error(NOT_CONFIRMED, { cause: error });
    throw error;
  }
}

export const recoveryPhrase: InitStep = { name: "recovery-phrase", plan, apply };
