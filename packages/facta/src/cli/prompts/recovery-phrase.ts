/*
 * The questions of the recovery-phrase step: terminal text only, no keys and no files. The phrase
 * goes to `Prompt.write` and nowhere else.
 */

export interface Prompt {
  /** The line typed; rejects with `PromptClosedError` when the input closes instead. */
  ask(question: string): Promise<string>;
  /** Both stdin and stdout are a terminal. */
  readonly isInteractive: boolean;
  write(text: string): void;
}

export class PromptClosedError extends Error {
  constructor() {
    super("the input closed without an answer");
    this.name = "PromptClosedError";
  }
}

export interface PhraseDraft {
  readonly phrase: string;
  /** 1-based positions of the words to ask for. */
  readonly confirmPositions: readonly number[];
  commit(): Promise<unknown>;
  discard(): void;
}

/** Clears the screen (2J) and the scrollback (3J), where the words would stay readable; cursor home. */
export const CLEAR_SCREEN = "\u001b[2J\u001b[3J\u001b[H";
const COLUMNS = 4;
const WORD_WIDTH = 10;
const ATTEMPTS = 3;
const WARNING =
  "Write these words down. They are shown once and are not stored on this device. " +
  "You need them if you lose every device.";

export function formatWords(phrase: string): string {
  const cells = phrase.split(" ").map((word, i) => `${String(i + 1).padStart(2)}. ${word.padEnd(WORD_WIDTH)}`);
  const rows = Array.from({ length: Math.ceil(cells.length / COLUMNS) }, (_, row) =>
    cells.slice(row * COLUMNS, (row + 1) * COLUMNS).join(" ").trimEnd(),
  );
  return rows.join("\n");
}

/** Yes is the default; anything else than yes or no is asked again. */
export async function askFirstDevice(prompt: Prompt): Promise<boolean> {
  for (;;) {
    const answer = (await prompt.ask("Is this the first device in your sync group? [Y/n] ")).trim();
    if (/^(y(es)?)?$/i.test(answer)) return true;
    if (/^no?$/i.test(answer)) return false;
  }
}

async function answersMatch(prompt: Prompt, draft: PhraseDraft): Promise<boolean> {
  const words = draft.phrase.split(" ");
  let matches = true;
  // Every position is asked before the verdict, which does not say which word was wrong.
  for (const position of draft.confirmPositions) {
    const answer = await prompt.ask(`Word ${position}: `);
    matches = answer.trim().toLowerCase() === words[position - 1] && matches;
  }
  return matches;
}

/** Shows the phrase and asks for the chosen words; false after three wrong attempts. */
export async function confirmPhrase(prompt: Prompt, draft: PhraseDraft): Promise<boolean> {
  prompt.write(`\n${formatWords(draft.phrase)}\n\n${WARNING}\n\n`);
  for (let left = ATTEMPTS - 1; left >= 0; left--) {
    if (await answersMatch(prompt, draft)) return true;
    if (left > 0) prompt.write(`Those words do not match. Attempts left: ${left}.\n`);
  }
  return false;
}
