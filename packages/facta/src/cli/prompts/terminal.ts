import { createInterface } from "node:readline/promises";
import { PromptClosedError, type Prompt } from "./recovery-phrase.ts";

type Stream<T> = T & { readonly isTTY?: boolean };

/** A `Prompt` on two streams. Ctrl-C and Ctrl-D close the question. */
export function terminalPrompt(
  input: Stream<NodeJS.ReadableStream>,
  output: Stream<NodeJS.WritableStream>,
): Prompt {
  return {
    isInteractive: input.isTTY === true && output.isTTY === true,
    write: (text) => void output.write(text),
    ask(question) {
      const readline = createInterface({ input, output });
      return new Promise((resolve, reject) => {
        const closed = (): void => {
          output.write("\n"); // the question left the cursor on its line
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
    },
  };
}
