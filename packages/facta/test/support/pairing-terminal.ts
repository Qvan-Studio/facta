import { readFile } from "node:fs/promises";
import { vi } from "vitest";
import { runJoin } from "../../src/cli/commands/join.ts";
import { runPair } from "../../src/cli/commands/pair.ts";
import type { PairingIo } from "../../src/cli/prompts/sas.ts";
import type { FactaPaths } from "../../src/home/paths.ts";

/* `facta pair` and `facta join` run in this process, each with a scripted terminal. */

export interface Terminal {
  readonly io: PairingIo;
  readonly out: string[];
  readonly err: string[];
  readonly questions: string[];
}

export function terminal(paths: FactaPaths, isTTY = false, answer: () => Promise<string | null> = async () => "y"): Terminal {
  const made: Omit<Terminal, "io"> = { out: [], err: [], questions: [] };
  const io: PairingIo = {
    paths,
    isTTY,
    out: (line) => void made.out.push(line),
    err: (line) => void made.err.push(line),
    ask: (question) => (made.questions.push(question), answer()),
    signal: new AbortController().signal,
  };
  return { ...made, io };
}

export const config = async (paths: FactaPaths): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(paths.config, "utf8")) as Record<string, unknown>;

export async function codeFrom(screen: Terminal): Promise<string> {
  return vi.waitFor(
    () => {
      const found = /(?:FACTA_PAIR_CODE=|Pairing code: )([0-9A-Z-]+)/.exec(screen.out.join("\n"))?.[1];
      if (found === undefined) throw new Error(`no code yet: ${screen.err.join()}`);
      return found;
    },
    { timeout: 10_000, interval: 20 },
  );
}

export async function both(a: Terminal, j: Terminal, joinArgs: readonly string[]) {
  const pairing = runPair([], a.io);
  const code = await codeFrom(a);
  const joining = runJoin([code, ...joinArgs], j.io);
  return { a: await pairing, j: await joining };
}
