import { readFile, rm } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../../src/adapters/sqlite/index.ts";
import { runInit } from "../../src/cli/commands/init.ts";
import type { InitContext } from "../../src/cli/init-steps/index.ts";
import { formatWords, PromptClosedError, type Prompt } from "../../src/cli/prompts/recovery-phrase.ts";
import { terminalPrompt } from "../../src/cli/prompts/terminal.ts";
import { useWorlds, type FakeWorld } from "./init-steps/context.ts";

const NOT_CONFIRMED = "Recovery phrase not confirmed; sync keys were not created.";
const NOTICE = 'Sync keys not created: run "facta init" in a terminal to set up sync.';
const CLEAR = "\u001b[2J\u001b[3J\u001b[H"; // screen, scrollback, cursor home
/** The step's line must hold whether the answer is yes or no. */
const STEP_LINE = "→ recovery-phrase ask whether this is your first device, and create sync keys if it is";

interface FakeUser {
  readonly prompt: Prompt;
  readonly questions: string[];
  screen(): string;
  /** The words as numbered on the screen. */
  words(): Map<number, string>;
}

/** Answers like a person: reads each asked word off the screen. `wrong` spoils that many answers. */
function fakeUser({ first = "", wrong = 0 } = {}): FakeUser {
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
      if (spoil > 0) {
        spoil -= 1;
        return "wrong";
      }
      return `  ${words().get(Number(position))?.toUpperCase()} `;
    },
  };
  return { prompt, questions, screen: () => written, words };
}

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function init(world: FakeWorld, prompt?: Prompt): Promise<Run> {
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

const keys = async (world: FakeWorld): Promise<Record<string, any>> =>
  JSON.parse(await readFile(world.ctx.paths.deviceKeys, "utf8")) as Record<string, any>;

async function storedTypes(world: FakeWorld): Promise<string[]> {
  const store = await createSqliteStore({ path: world.ctx.paths.db });
  try {
    return (await store.ops.groupOps()).map((op) => op.structure.type);
  } finally {
    await store.close();
  }
}

const BOTH = ["device-add/v1", "key-epoch/v1"];

describe("facta init and the recovery phrase", () => {
  const makeWorld = useWorlds();

  it("shows 24 numbered words once, confirms three of them, then creates the keys", async () => {
    const world = await makeWorld();
    const user = fakeUser();
    const run = await init(world, user.prompt);
    expect(run.code).toBe(0);
    expect(run.out).toContain(STEP_LINE);
    expect(user.questions[0]).toBe("Is this the first device in your sync group? [Y/n] ");
    expect(user.questions.slice(1).map((q) => /^Word \d+: $/.test(q))).toEqual([true, true, true]);
    expect([...user.words().keys()]).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(user.screen()).toContain("They are shown once and");
    expect(user.screen().endsWith(CLEAR)).toBe(true);
    expect(user.screen().split(CLEAR)).toHaveLength(2);
    const file = await keys(world);
    expect(file.group.recovery.signPublicKey).toEqual(expect.any(String));
    expect(file.bootstrap.ops).toHaveLength(2);
    expect(await storedTypes(world)).toEqual(BOTH);
    const phrase = [...user.words().values()].join(" ");
    expect(`${run.out}\n${run.err}`).not.toContain(phrase.split(" ").slice(0, 4).join(" "));
  });

  it("accepts a later attempt", async () => {
    const world = await makeWorld();
    const user = fakeUser({ wrong: 1 });
    expect((await init(world, user.prompt)).code).toBe(0);
    expect(user.questions).toHaveLength(7);
    expect(await storedTypes(world)).toEqual(BOTH);
  });

  it("creates nothing after three wrong attempts", async () => {
    const world = await makeWorld();
    const user = fakeUser({ wrong: 9 });
    const run = await init(world, user.prompt);
    expect(run.code).toBe(1);
    expect(run.out).toContain(NOT_CONFIRMED);
    expect(user.questions).toHaveLength(10);
    const file = await keys(world);
    expect(file.group.recovery).toBeUndefined();
    expect([file.epochs, file.bootstrap, file.currentEpochId]).toEqual([undefined, undefined, undefined]);
    expect(await storedTypes(world)).toEqual([]);
    expect(user.screen()).not.toContain(CLEAR);
  });

  it("stops init when the input closes at a question", async () => {
    const world = await makeWorld();
    const user = fakeUser();
    const closed: Prompt = { ...user.prompt, ask: () => Promise.reject(new PromptClosedError()) };
    const run = await init(world, closed);
    expect(run.code).toBe(1);
    expect(run.err).toContain(NOT_CONFIRMED);
    expect((await keys(world)).group.recovery).toBeUndefined();
    expect(world.fake.modelPresent).toBe(false); // nothing after this step ran
  });

  it("skips with a notice without a terminal, and succeeds", async () => {
    const world = await makeWorld();
    const run = await init(world);
    expect(run.code).toBe(0);
    expect(run.out.split(NOTICE)).toHaveLength(2);
    expect((await keys(world)).group.recovery).toBeUndefined();
    expect((await keys(world)).device.kemSeed).toBeUndefined(); // the adapter never loaded
  });

  it("points a further device at pairing", async () => {
    const world = await makeWorld();
    const user = fakeUser({ first: "n" });
    const run = await init(world, user.prompt);
    expect(run.code).toBe(0);
    expect(run.out).toContain(STEP_LINE);
    expect(run.out).not.toContain("show your recovery phrase");
    expect(user.screen()).toContain('run "facta pair" on a device in the group, then "facta join <code>" here.');
    expect(user.words().size).toBe(0);
    expect((await keys(world)).group.recovery).toBeUndefined();
  });

  it("asks nothing and changes no key when the keys exist", async () => {
    const world = await makeWorld();
    await init(world, fakeUser().prompt);
    const before = await readFile(world.ctx.paths.deviceKeys, "utf8");
    const user = fakeUser();
    const run = await init(world, user.prompt);
    expect(run.code).toBe(0);
    expect(run.out).toContain("Sync keys already exist.");
    expect(run.out).not.toContain("Re-appended");
    expect(user.questions).toEqual([]);
    expect(await readFile(world.ctx.paths.deviceKeys, "utf8")).toBe(before);
  });

  it.each(["with a terminal", "without one"])("re-appends missing bootstrap ops %s, and says so", async (how) => {
    const world = await makeWorld();
    await init(world, fakeUser().prompt);
    const before = await readFile(world.ctx.paths.deviceKeys, "utf8");
    await Promise.all(["", "-wal", "-shm"].map((end) => rm(`${world.ctx.paths.db}${end}`, { force: true })));
    const user = fakeUser();
    const run = await init(world, how === "with a terminal" ? user.prompt : undefined);
    expect(run.code).toBe(0);
    expect(run.out).toContain("Re-appended the missing bootstrap ops from the key file.");
    expect(user.questions).toEqual([]);
    expect(await storedTypes(world)).toEqual(BOTH);
    expect(await readFile(world.ctx.paths.deviceKeys, "utf8")).toBe(before);
  });
});

describe("the prompts", () => {
  it("numbers the words in four columns", () => {
    const words = Array.from({ length: 24 }, (_, i) => `w${i + 1}`);
    const lines = formatWords(words.join(" ")).split("\n");
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatch(/^ 1\. w1 +2\. w2 +3\. w3 +4\. w4$/);
    expect(lines[5]).toMatch(/^21\. w21 .*24\. w24$/);
  });

  const terminal = (isTTY: boolean) => {
    const input = Object.assign(new PassThrough(), { isTTY });
    const output = Object.assign(new PassThrough(), { isTTY });
    return { input, prompt: terminalPrompt(input, output) };
  };

  it("is interactive only when both ends are terminals", () => {
    expect(terminal(true).prompt.isInteractive).toBe(true);
    expect(terminal(false).prompt.isInteractive).toBe(false);
    const half = terminalPrompt(Object.assign(new PassThrough(), { isTTY: true }), new PassThrough());
    expect(half.isInteractive).toBe(false);
  });

  it("returns the line typed", async () => {
    const { input, prompt } = terminal(false);
    const answer = prompt.ask("? ");
    input.write("made up\n");
    expect(await answer).toBe("made up");
  });

  it("rejects when the input closes instead of answering", async () => {
    const { input, prompt } = terminal(false);
    const answer = prompt.ask("? ");
    input.end();
    await expect(answer).rejects.toBeInstanceOf(PromptClosedError);
  });
});
