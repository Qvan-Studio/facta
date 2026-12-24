import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { INIT_STEPS, StepFailure, type InitContext, type InitStep, type StepPlan } from "../init-steps/index.ts";
import { unsupportedPlatformMessage } from "../init-steps/preflight.ts";

/*
 * `facta init [--yes] [--no-service] [--system-node]`: flags, the platform check, then every step's plan, one
 * confirmation and the applies. Exit 0 done, 1 failed, 2 usage or not confirmed.
 */

export interface InitIo {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** Whether a question can be asked. */
  readonly isTTY: boolean;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly confirm: (question: string) => Promise<boolean>;
  readonly createContext: (
    output: Pick<InitContext, "print" | "progress">,
    options: { readonly systemNode: boolean },
  ) => Promise<InitContext>;
}

interface Flags {
  readonly yes: boolean;
  readonly systemNode: boolean;
}

/** A step with its plan, or with why its agent cannot be set up. */
type Planned = { readonly step: InitStep } & ({ readonly plan: StepPlan } | { readonly failure: StepFailure });

const NAME_WIDTH = 15;
const MARKS = { present: "✓", change: "→", skipped: "-", failed: "✗" } as const;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const line = (mark: keyof typeof MARKS, name: string, detail: string): string =>
  `${MARKS[mark]} ${name.padEnd(NAME_WIDTH)}${detail}`;

function parseFlags(args: readonly string[]): Flags | { error: string } {
  try {
    // --no-service is all there is until #27 adds the service.
    const boolean = { type: "boolean" } as const;
    const options = { yes: boolean, "no-service": boolean, "system-node": boolean };
    const { values } = parseArgs({ args: [...args], options, allowPositionals: false, strict: true });
    return { yes: values.yes === true, systemNode: values["system-node"] === true };
  } catch (error) {
    return { error: messageOf(error) };
  }
}

async function planAll(ctx: InitContext): Promise<Planned[]> {
  const planned: Planned[] = [];
  for (const step of INIT_STEPS) {
    try {
      planned.push({ step, plan: await step.plan(ctx) });
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      planned.push({ step, failure: error });
    }
  }
  return planned;
}

/** True when there is nothing to ask about or the user agreed. */
async function confirmed(planned: readonly Planned[], io: InitIo): Promise<boolean> {
  const changes = planned.flatMap((item) =>
    "plan" in item && item.plan.state === "change" ? [line("change", item.step.name, item.plan.detail)] : [],
  );
  if (changes.length === 0) return true;
  io.out(["facta init will:", ...changes].join("\n"));
  return io.confirm("Make these changes? [y/N] ");
}

function reportFailure(name: string, failure: StepFailure, out: InitIo["out"]): void {
  out(line("failed", name, failure.message));
  out(`  ${failure.manual}`);
}

/** Applies one step and prints its line. False when its agent could not be set up. */
async function runStep(item: Planned, ctx: InitContext, out: InitIo["out"]): Promise<boolean> {
  const { name } = item.step;
  if ("failure" in item) {
    reportFailure(name, item.failure, out);
    return false;
  }
  const { plan } = item;
  if (plan.state === "change") {
    try {
      await item.step.apply(ctx);
    } catch (error) {
      if (!(error instanceof StepFailure)) throw new Error(`${name}: ${messageOf(error)}`, { cause: error });
      reportFailure(name, error, out);
      return false;
    }
  }
  out(line(plan.state, name, plan.detail));
  for (const note of plan.notes ?? []) out(`  ${note}`);
  if (plan.state === "skipped" && !plan.notes?.includes(plan.manual)) out(`  ${plan.manual}`);
  return true;
}

async function runSteps({ yes, systemNode }: Flags, io: InitIo): Promise<number> {
  // An empty text only erases the line.
  const progress = process.stdout.isTTY
    ? (text: string) => void process.stdout.write(`\r\u001b[K${text === "" ? "" : `  ${text}`}`)
    : null;
  const ctx = await io.createContext({ print: (text) => io.out(`  ${text}`), progress }, { systemNode });
  const planned = await planAll(ctx);
  if (!yes && !(await confirmed(planned, io))) {
    io.err("Nothing was changed.");
    return 2;
  }
  let failed = false;
  for (const item of planned) {
    if (!(await runStep(item, ctx, io.out))) failed = true;
  }
  return failed ? 1 : 0;
}

export async function runInit(args: readonly string[], io: InitIo): Promise<number> {
  const flags = parseFlags(args);
  if ("error" in flags) {
    io.err(`facta init: ${flags.error}`);
    return 2;
  }
  const unsupported = unsupportedPlatformMessage(io.platform, io.arch);
  if (unsupported !== null) {
    io.err(unsupported);
    return 1;
  }
  if (!flags.yes && !io.isTTY) {
    io.err("facta init: run again with --yes to continue non-interactively");
    return 2;
  }
  try {
    return await runSteps(flags, io);
  } catch (error) {
    io.err(`facta init: ${messageOf(error)}`); // no stack: the messages are written for the user
    return 1;
  }
}

/** A no when the input closes without an answer (Ctrl-D): the question itself then never settles. */
export function ask(question: string, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<boolean> {
  const readline = createInterface({ input, output });
  return new Promise((resolve, reject) => {
    const unanswered = (): void => {
      output.write("\n"); // the prompt left the cursor on its line
      resolve(false);
    };
    readline.once("close", unanswered);
    readline.question(question).then((answer) => {
      readline.off("close", unanswered);
      readline.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    }, reject);
  });
}

export function run(args: readonly string[]): Promise<number> {
  return runInit(args, {
    platform: process.platform,
    arch: process.arch,
    isTTY: process.stdin.isTTY === true,
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
    confirm: (question) => ask(question, process.stdin, process.stdout),
    createContext: async (output, options) => (await import("../wire.ts")).createInitContext(output, options),
  });
}
