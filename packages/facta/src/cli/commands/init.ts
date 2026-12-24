import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { relayOrigin } from "../../home/config.ts";
import { INIT_STEPS, relay, type InitContext } from "../init-steps/index.ts";
import { unsupportedNodeMessage, unsupportedPlatformMessage } from "../init-steps/preflight.ts";
import { nextSteps } from "../next-steps.ts";
import { applySteps, line, messageOf, planSteps, type Planned } from "../step-runner.ts";

/*
 * `facta init [--yes] [--no-service] [--system-node] [--relay <url>]`: flags, the platform and Node checks, then every step's plan, one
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
    options: { readonly systemNode: boolean; readonly noService: boolean; readonly relayUrl: string | null },
  ) => Promise<InitContext>;
}

interface Flags {
  readonly yes: boolean;
  readonly systemNode: boolean;
  readonly noService: boolean;
  /** The relay's origin, or null. */
  readonly relayUrl: string | null;
}

/** Never echoes the value: a URL can carry a password. */
const BAD_RELAY = "--relay must be https://host[:port] (http: only for this machine)";

function parseFlags(args: readonly string[]): Flags | { error: string } {
  try {
    const boolean = { type: "boolean" } as const;
    const options = { yes: boolean, "no-service": boolean, "system-node": boolean, relay: { type: "string" } } as const;
    const { values } = parseArgs({ args: [...args], options, allowPositionals: false, strict: true });
    const relayUrl = values.relay === undefined ? null : relayOrigin(values.relay);
    if (values.relay !== undefined && relayUrl === null) return { error: BAD_RELAY };
    return {
      relayUrl,
      yes: values.yes === true,
      systemNode: values["system-node"] === true,
      noService: values["no-service"] === true,
    };
  } catch (error) {
    return { error: messageOf(error) };
  }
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

const AGENT_STEPS: ReadonlySet<string> = new Set(["claude-code", "codex"]);

const agentsChanged = (planned: readonly Planned[]): boolean =>
  planned.some((item) => "plan" in item && item.plan.state === "change" && AGENT_STEPS.has(item.step.name));

async function runSteps({ yes, systemNode, noService, relayUrl }: Flags, io: InitIo): Promise<number> {
  // An empty text only erases the line.
  const progress = process.stdout.isTTY
    ? (text: string) => void process.stdout.write(`\r\u001b[K${text === "" ? "" : `  ${text}`}`)
    : null;
  const output = { print: (text: string) => io.out(`  ${text}`), progress };
  const ctx = await io.createContext(output, { systemNode, noService, relayUrl });
  // Last, so it finds the sync keys and the daemon the earlier steps made.
  const planned = await planSteps(relayUrl === null ? INIT_STEPS : [...INIT_STEPS, relay], ctx);
  if (!yes && !(await confirmed(planned, io))) {
    io.err("Nothing was changed.");
    return 2;
  }
  const code = await applySteps(planned, ctx, io.out);
  if (code === 0) io.out(nextSteps({ home: ctx.paths.home, platform: ctx.platform, agentsChanged: agentsChanged(planned) }));
  return code;
}

export async function runInit(args: readonly string[], io: InitIo): Promise<number> {
  const flags = parseFlags(args);
  if ("error" in flags) {
    io.err(`facta init: ${flags.error}`);
    return 2;
  }
  // Checked here as well as in preflight: an old Node cannot load what `createContext` needs.
  const unsupported = unsupportedPlatformMessage(io.platform, io.arch) ?? unsupportedNodeMessage(process.versions.node);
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
