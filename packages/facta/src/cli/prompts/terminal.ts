import { Writable } from "node:stream";
import { createInterface, type Interface } from "node:readline/promises";
import { PromptClosedError, type Prompt } from "./recovery-phrase.ts";

type Stream<T> = T & { readonly isTTY?: boolean };

/** A `Prompt` that can also ask for a line that must not be seen. */
export interface TerminalPrompt extends Prompt {
  /** As `ask`, and nothing typed is written to the output. */
  askHidden(question: string): Promise<string>;
}

/** The line typed; rejects with `PromptClosedError` when the input closes instead. */
function answered(readline: Interface, question: string, newline: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const closed = (): void => {
      newline(); // the question left the cursor on its line
      reject(new PromptClosedError());
    };
    readline.once("close", closed);
    readline.once("SIGINT", () => readline.close());
    readline.question(question).then((answer) => {
      readline.off("close", closed);
      readline.close();
      resolve(answer);
    }, reject);
  });
}

/** A `Prompt` on two streams. Ctrl-C and Ctrl-D close the question. */
export function terminalPrompt(
  input: Stream<NodeJS.ReadableStream>,
  output: Stream<NodeJS.WritableStream>,
): TerminalPrompt {
  const newline = (): void => void output.write("\n");
  return {
    isInteractive: input.isTTY === true && output.isTTY === true,
    write: (text) => void output.write(text),
    ask: (question) => answered(createInterface({ input, output }), question, newline),
    async askHidden(question) {
      output.write(question);
      // `terminal`: the input goes to raw mode, so the terminal itself echoes nothing either.
      const dropped = new Writable({ write: (_chunk, _encoding, done) => done() });
      const readline = createInterface({ input, output: dropped, terminal: true, historySize: 0 });
      const answer = await answered(readline, "", newline);
      newline();
      return answer;
    },
  };
}
