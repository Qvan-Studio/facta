import { createInterface } from "node:readline";
import { normalizeCrockford32 } from "@qvan-studio/facta-protocol";
import type { PairUi } from "../../app/pairing-channel.ts";
import type { FactaPaths } from "../../home/paths.ts";
import { PromptClosedError } from "./recovery-phrase.ts";
import { terminalPrompt } from "./terminal.ts";

/*
 * The terminal of `facta pair` and `facta join`. With stdout not a terminal (scripts, the
 * two-replica job) the code and the digits are printed as `FACTA_PAIR_CODE=` and `FACTA_SAS=`
 * lines and each answer is one line of stdin.
 */

export interface PairingIo {
  readonly paths: FactaPaths;
  /** Whether stdout is a terminal. */
  readonly isTTY: boolean;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** One line of input; null when it closed or the user interrupted. */
  readonly ask: (question: string) => Promise<string | null>;
  /** Aborted by Ctrl-C. */
  readonly signal: AbortSignal;
}

const CODE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** `XXXXX-XXXXX-XXXXX-XXXXX-XXXXXX`. */
export const formatCode = (code: string): string =>
  [code.slice(0, 5), code.slice(5, 10), code.slice(10, 15), code.slice(15, 20), code.slice(20)].join("-");

/** The mailbox id in what the user typed (dashes, lower case, O for 0), or null. */
export function parseCode(text: string): string | null {
  const code = normalizeCrockford32(text);
  return CODE.test(code) ? code : null;
}

const yes = (answer: string | null): boolean => answer !== null && /^y(es)?$/i.test(answer.trim());

export function pairingUi(io: PairingIo, command: (code: string) => string): PairUi {
  return {
    showCode(code) {
      if (!io.isTTY) return io.out(`FACTA_PAIR_CODE=${code}`);
      io.out(`Pairing code: ${formatCode(code)}`);
      io.out("On the new device, run:");
      io.out(`  ${command(formatCode(code))}`);
      io.out("Waiting up to 10 minutes.");
    },
    async confirmSas(sas) {
      if (!io.isTTY) io.out(`FACTA_SAS=${sas}`);
      const shown = `${sas.slice(0, 3)} ${sas.slice(3)}`;
      const answer = await io.ask(io.isTTY ? `Does the other device show ${shown}? [y/N] ` : "");
      return answer === null ? null : yes(answer);
    },
    async confirm(question) {
      if (!io.isTTY) io.out(`${question} [y/N]`);
      return yes(await io.ask(io.isTTY ? `${question} [y/N] ` : ""));
    },
    write: io.out,
  };
}

/** Lines of a stream that is not a terminal: none is lost between two questions. */
export function lineReader(input: NodeJS.ReadableStream, signal: AbortSignal): () => Promise<string | null> {
  const lines = createInterface({ input, signal })[Symbol.asyncIterator]();
  const interrupted = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
  return async () => {
    const next = lines.next().then((line) => (line.done === true ? null : line.value));
    return signal.aborted ? null : Promise.race([next, interrupted]);
  };
}

/** This process's terminal. A second Ctrl-C ends it the usual way. */
export function processIo(paths: FactaPaths): PairingIo {
  const interrupt = new AbortController();
  process.once("SIGINT", () => interrupt.abort());
  const prompt = terminalPrompt(process.stdin, process.stdout);
  let piped: (() => Promise<string | null>) | undefined;
  const ask = async (question: string): Promise<string | null> => {
    if (process.stdin.isTTY !== true) {
      process.stdout.write(question);
      return (piped ??= lineReader(process.stdin, interrupt.signal))();
    }
    try {
      return await prompt.ask(question);
    } catch (error) {
      if (error instanceof PromptClosedError) return null;
      throw error;
    }
  };
  return {
    paths,
    isTTY: process.stdout.isTTY === true,
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
    ask,
    signal: interrupt.signal,
  };
}
