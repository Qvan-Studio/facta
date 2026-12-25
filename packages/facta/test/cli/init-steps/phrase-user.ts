import { readFile } from "node:fs/promises";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import { runInit } from "../../../src/cli/commands/init.ts";
import type { InitContext } from "../../../src/cli/init-steps/index.ts";
import type { Prompt } from "../../../src/cli/prompts/recovery-phrase.ts";
import type { FakeWorld } from "./context.ts";

/* A person at the terminal for the recovery-phrase step, and what `facta init` left behind. */

export interface FakeUser {
  readonly prompt: Prompt;
  readonly questions: string[];
  screen(): string;
  /** The words as numbered on the screen. */
  words(): Map<number, string>;
}

interface FakeUserOptions {
  readonly first?: string;
  /** Spoils that many word answers. */
  readonly wrong?: number;
  /** Runs before the third word is typed: the last moment before the confirmed phrase is stored. */
  readonly beforeLastWord?: () => Promise<unknown>;
}

/** Answers like a person: reads each asked word off the screen. */
export function fakeUser({ first = "", wrong = 0, beforeLastWord }: FakeUserOptions = {}): FakeUser {
  let written = "";
  let spoil = wrong;
  const questions: string[] = [];
  const words = (): Map<number, string> =>
    new Map([...written.matchAll(/(\d+)\. ([a-z]+)/g)].map((m) => [Number(m[1]), m[2] as string]));
  const prompt: Prompt = {
    isInteractive: true,
    write: (text) => void (written += text),
    ask: async (question) => {
      questions.push(question);
      const position = /Word (\d+)/.exec(question)?.[1];
      if (position === undefined) return first;
      if (questions.filter((q) => q.startsWith("Word ")).length === 3) await beforeLastWord?.();
      if (spoil > 0) {
        spoil -= 1;
        return "wrong";
      }
      return `  ${words().get(Number(position))?.toUpperCase()} `;
    },
  };
  return { prompt, questions, screen: () => written, words };
}

export interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

export async function init(world: FakeWorld, prompt?: Prompt): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: InitContext = prompt === undefined ? world.ctx : { ...world.ctx, prompt };
  const code = await runInit(["--yes"], {
    platform: process.platform,
    arch: process.arch,
    isTTY: prompt !== undefined,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    confirm: () => Promise.resolve(true),
    createContext: (output) => Promise.resolve({ ...ctx, ...output, print: (line) => out.push(line) }),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

export const keys = async (world: FakeWorld): Promise<Record<string, any>> =>
  JSON.parse(await readFile(world.ctx.paths.deviceKeys, "utf8")) as Record<string, any>;

export async function storedTypes(world: FakeWorld): Promise<string[]> {
  const store = await createSqliteStore({ path: world.ctx.paths.db });
  try {
    return (await store.ops.groupOps()).map((op) => op.structure.type);
  } finally {
    await store.close();
  }
}
