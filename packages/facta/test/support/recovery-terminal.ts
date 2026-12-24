import type { RecoveryIo } from "../../src/cli/commands/recovery.ts";
import { PromptClosedError } from "../../src/cli/prompts/recovery-phrase.ts";
import type { FactaPaths } from "../../src/home/paths.ts";
import { testControl, type TestControl } from "./daemon-control.ts";

/* The terminal of `facta recovery`, scripted. Everything shown is kept, to look for secrets in it. */

export interface Script {
  /** The next line typed; null: the input closed. */
  readonly answer: (question: string) => string | null;
  readonly isTTY?: boolean;
}

export interface RecoveryTerminal {
  readonly io: RecoveryIo;
  readonly control: TestControl;
  readonly out: string[];
  readonly err: string[];
  readonly questions: string[];
  /** What `write` put on the screen, as is. */
  readonly screen: string[];
}

export function recoveryTerminal(paths: FactaPaths, { answer, isTTY = true }: Script): RecoveryTerminal {
  const made = { out: [] as string[], err: [] as string[], questions: [] as string[], screen: [] as string[] };
  const control = testControl(paths);
  const typed = async (question: string): Promise<string> => {
    made.questions.push(question);
    const line = answer(question);
    if (line === null) throw new PromptClosedError();
    return line;
  };
  const io: RecoveryIo = {
    paths,
    out: (line) => void made.out.push(line),
    err: (line) => void made.err.push(line),
    prompt: { isInteractive: isTTY, write: (text) => void made.screen.push(text), ask: typed, askHidden: typed },
    control,
  };
  return { ...made, io, control };
}
