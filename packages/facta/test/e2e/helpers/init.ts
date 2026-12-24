import { fileURLToPath } from "node:url";
import { bunPath } from "./package.ts";
import { exitOf, hasExited, start, waitFor, type Started } from "./processes.ts";

/*
 * `facta init` without a service. Only a terminal gets sync keys: the first device is asked for some words of its recovery
 * phrase. The phrase stays in this process's memory; no error, log or artifact shows what `init` printed.
 */

const PTY = fileURLToPath(new URL("pty.mjs", import.meta.url));
const INIT_WITHIN_MS = 10 * 60_000; // a first run downloads the model
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const FIRST_DEVICE = "Is this the first device in your sync group? [Y/n] ";

interface InitOptions {
  readonly entry: string;
  readonly env: Readonly<Record<string, string>>;
  readonly args: readonly string[];
}

/** The lines of `init`'s steps: they name files and states, never a word of the phrase. */
const stepLines = (output: string): string => output.replace(ANSI, "").split(/\r?\n/).filter((line) => /^[✓→✗-] /.test(line)).join("\n");

async function finished(started: Started, output: () => string): Promise<string> {
  const code = await exitOf(started, "facta init", INIT_WITHIN_MS);
  if (code !== 0) throw new Error(`facta init exited ${code}:\n${stepLines(output())}\n${started.output.stderr}`);
  return stepLines(output());
}

/** The numbered words of the phrase, `" 1. abandon    2. ability"`. */
function wordsIn(screen: string): Map<number, string> {
  return new Map([...screen.matchAll(/(?<![\w.])(\d{1,2})\. ([a-z]+)/g)].map(([, position, word]) => [Number(position), word as string]));
}

/** The first device: `init` in a terminal, answered from what it shows. Returns its step lines. */
export async function initFirstDevice({ entry, env, args }: InitOptions): Promise<string> {
  const started = start(bunPath(), [PTY, process.execPath, entry, "init", "--yes", "--no-service", ...args], { env });
  const { child, output } = started;
  const screen = (): string => output.stdout.replace(ANSI, "");
  const type = (text: string): void => void child.stdin?.write(`${text}\n`);
  const ended = finished(started, () => output.stdout);
  let answered = 0;
  let asked = false;
  const answer = async (): Promise<string> => {
    await waitFor("facta init to store the sync keys", INIT_WITHIN_MS, () => {
      const shown = screen();
      if (!asked && shown.includes(FIRST_DEVICE)) {
        asked = true;
        type("y");
      }
      const questions = [...shown.matchAll(/Word (\d+): /g)];
      const question = questions[answered];
      if (question !== undefined) {
        answered += 1;
        type(wordsIn(shown).get(Number(question[1])) ?? "?");
      }
      return hasExited(child) || shown.includes("Sync keys created.");
    });
    return ended;
  };
  return Promise.race([ended, answer()]);
}

/** Another device, without a terminal: no sync keys, which `facta join` brings. */
export function initOtherDevice({ entry, env, args }: InitOptions): Promise<string> {
  const started = start(process.execPath, [entry, "init", "--yes", "--no-service", ...args], { env });
  return finished(started, () => started.output.stdout);
}
