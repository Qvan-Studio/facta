import type { RestoreUi } from "../../app/recovery-restore.ts";
import { DISCARD_OWN_GROUP } from "../../app/own-group.ts";
import type { DeviceEntry } from "../../core/trust/directory.ts";
import { printable } from "../printable.ts";
import { PromptClosedError, type Prompt } from "./recovery-phrase.ts";

/* The questions of `facta recovery restore`. The phrase is asked in the command, never here. */

const REMOVE_QUESTION = "Remove these devices? They may be lost or stolen. [Y/n] ";
const SHORT_ID = 8;

/** Null when the input closed instead of answering. */
async function answer(prompt: Prompt, question: string): Promise<string | null> {
  try {
    return (await prompt.ask(question)).trim();
  } catch (error) {
    if (error instanceof PromptClosedError) return null;
    throw error;
  }
}

export function restoreUi(prompt: Prompt, out: (line: string) => void): RestoreUi {
  return {
    async confirmDiscard() {
      return /^y(es)?$/i.test((await answer(prompt, `${DISCARD_OWN_GROUP} [y/N] `)) ?? "");
    },
    async confirmRemoval(devices: readonly DeviceEntry[]) {
      out("Other devices in this group:");
      for (const { name, deviceId } of devices) out(`  ${printable(name)} (${deviceId.slice(0, SHORT_ID)})`);
      const typed = await answer(prompt, REMOVE_QUESTION);
      return typed === null ? null : /^(y(es)?)?$/i.test(typed);
    },
    write: out,
  };
}
